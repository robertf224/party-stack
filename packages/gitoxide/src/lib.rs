//! Node bindings over gitoxide, shaped for `@party-stack/effect-git`.
//!
//! Every operation runs on a blocking thread and resolves with either its value or a
//! [`GitFailure`]. Failures carry gitoxide's own error classification, so callers can tell
//! "not found" from "conflict" or "retryable" without matching messages. A rejected promise
//! means a bug in this binding, not a git failure.

use gix::error::Class;
use gix::revision::walk::Sorting;
use gix::traverse::commit::simple::CommitTimeOrder;
use napi::Either;
use napi::bindgen_prelude::Buffer;
use napi_derive::napi;

/// gitoxide's error classes, which suggest how a caller can recover.
#[napi(string_enum)]
pub enum GitErrorClass {
    Cancelled,
    Corruption,
    ResourceExhaustion,
    Validation,
    Unsupported,
    Unauthenticated,
    PermissionDenied,
    Conflict,
    NotFound,
    Retryable,
    /// gitoxide did not classify the error.
    Unknown,
}

/// A git operation failed. Resolved, not thrown, so its class survives the napi boundary.
#[napi(object)]
pub struct GitFailure {
    #[napi(js_name = "_tag", ts_type = "\"GitFailure\"")]
    pub tag: String,
    pub class: GitErrorClass,
    pub message: String,
}

fn failure(class: GitErrorClass, message: impl Into<String>) -> GitFailure {
    GitFailure {
        tag: "GitFailure".into(),
        class,
        message: message.into(),
    }
}

impl From<gix::Error> for GitFailure {
    fn from(error: gix::Error) -> Self {
        let class = match error.dominant_class() {
            Some(Class::Cancelled) => GitErrorClass::Cancelled,
            Some(Class::Corruption) => GitErrorClass::Corruption,
            Some(Class::ResourceExhaustion(_)) => GitErrorClass::ResourceExhaustion,
            Some(Class::Validation) => GitErrorClass::Validation,
            Some(Class::Unsupported) => GitErrorClass::Unsupported,
            Some(Class::Unauthenticated) => GitErrorClass::Unauthenticated,
            Some(Class::PermissionDenied) => GitErrorClass::PermissionDenied,
            Some(Class::Conflict) => GitErrorClass::Conflict,
            Some(Class::NotFound) => GitErrorClass::NotFound,
            Some(Class::Retryable) => GitErrorClass::Retryable,
            _ => GitErrorClass::Unknown,
        };
        failure(class, describe(&error))
    }
}

/// The error and its causes, one per line.
fn describe(error: &gix::Error) -> String {
    let mut message = error.to_string();
    let mut source = std::error::Error::source(error);
    while let Some(cause) = source {
        message.push_str(&format!("\ncaused by: {cause}"));
        source = cause.source();
    }
    message
}

/// Run blocking gitoxide work off the JS thread.
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, GitFailure> + Send + 'static,
) -> napi::Result<Either<T, GitFailure>> {
    let result = tokio::task::spawn_blocking(work)
        .await
        .map_err(|error| napi::Error::from_reason(format!("git task panicked: {error}")))?;
    Ok(match result {
        Ok(value) => Either::A(value),
        Err(failure) => Either::B(failure),
    })
}

/// gitoxide classes an unknown revision as invalid input caused by a missing object or
/// reference. Treat any missing cause as absence.
fn not_found(error: &gix::Error) -> bool {
    error.is_not_found()
}

/// Discover the repository containing `directory`, searching upwards like `git` does.
#[napi]
pub async fn discover(directory: String) -> napi::Result<Either<Repository, GitFailure>> {
    blocking(move || {
        let repo = gix::discover(&directory)?;
        Ok(Repository {
            inner: repo.into_sync(),
        })
    })
    .await
}

/// Open the repository at exactly `path`, either a work tree or a `.git` directory.
#[napi]
pub async fn open(path: String) -> napi::Result<Either<Repository, GitFailure>> {
    blocking(move || {
        let repo = gix::open(&path)?;
        Ok(Repository {
            inner: repo.into_sync(),
        })
    })
    .await
}

#[napi(object)]
pub struct Head {
    /// The commit HEAD points at, or `null` on an unborn branch.
    pub id: Option<String>,
    /// The branch HEAD refers to, such as `refs/heads/main`, or `null` when detached.
    pub reference_name: Option<String>,
}

#[napi(object)]
pub struct Commit {
    pub id: String,
    pub parents: Vec<String>,
    /// Seconds since the Unix epoch.
    pub author_time: i64,
    /// Seconds since the Unix epoch.
    pub committer_time: i64,
    pub summary: String,
}

#[napi(object)]
pub struct LogOptions {
    /// Revisions to start from.
    pub from: Vec<String>,
    /// Revisions whose ancestors are excluded, like `^rev`.
    pub hide: Option<Vec<String>>,
    /// Follow only the first parent of merge commits.
    pub first_parent: Option<bool>,
    /// Stop at commits older than this, in seconds since the Unix epoch.
    pub since: Option<i64>,
    pub limit: Option<u32>,
}

#[napi(object)]
pub struct Reference {
    /// The full name, such as `refs/remotes/origin/HEAD`.
    pub name: String,
    /// The object this reference points to after following symbolic references.
    pub id: Option<String>,
    /// The reference this one points to, when it is symbolic.
    pub symbolic_target: Option<String>,
}

#[napi]
pub struct Repository {
    inner: gix::ThreadSafeRepository,
}

fn peel_commit<'repo>(
    repo: &'repo gix::Repository,
    revision: &str,
) -> Result<gix::Commit<'repo>, GitFailure> {
    let id = repo.rev_parse_single(revision).map_err(|error| {
        if not_found(&error) {
            failure(
                GitErrorClass::NotFound,
                format!("revision {revision:?} not found"),
            )
        } else {
            error.into()
        }
    })?;
    Ok(id.object()?.peel_to_commit()?)
}

fn to_commit(commit: &gix::Commit<'_>) -> Result<Commit, GitFailure> {
    let summary = commit.message()?.summary().to_string();
    Ok(Commit {
        id: commit.id.to_string(),
        parents: commit.parent_ids().map(|id| id.to_string()).collect(),
        author_time: commit.author()?.seconds(),
        committer_time: commit.time()?.seconds,
        summary,
    })
}

fn walk<'repo>(
    repo: &'repo gix::Repository,
    options: &LogOptions,
) -> Result<impl Iterator<Item = Result<gix::Commit<'repo>, GitFailure>>, GitFailure> {
    let tips = options
        .from
        .iter()
        .map(|revision| peel_commit(repo, revision).map(|commit| commit.id))
        .collect::<Result<Vec<_>, _>>()?;
    let hidden = options
        .hide
        .iter()
        .flatten()
        .map(|revision| peel_commit(repo, revision).map(|commit| commit.id))
        .collect::<Result<Vec<_>, _>>()?;
    let first_parent = options.first_parent.unwrap_or(false);
    let since = options.since;
    let sorting = match since {
        Some(seconds) => Sorting::ByCommitTimeCutoff {
            order: CommitTimeOrder::NewestFirst,
            seconds,
        },
        None => Sorting::ByCommitTime(CommitTimeOrder::NewestFirst),
    };
    let mut platform = repo.rev_walk(tips).sorting(sorting).with_hidden(hidden);
    if first_parent {
        platform = platform.first_parent_only();
    }
    let limit = options.limit.map_or(usize::MAX, |limit| limit as usize);
    let commits = platform
        .all()?
        .map(|info| -> Result<gix::Commit<'repo>, GitFailure> { Ok(info?.object()?) })
        // First-parent walks follow the chain and ignore the sorting's cutoff, so stop at the
        // first older commit like `git log --first-parent --since` does.
        .take_while(move |commit| match (first_parent, since, commit) {
            (true, Some(since), Ok(commit)) => {
                commit.time().map_or(true, |time| time.seconds >= since)
            }
            _ => true,
        })
        .take(limit);
    Ok(commits)
}

#[napi]
impl Repository {
    /// The `.git` directory.
    #[napi(getter)]
    pub fn git_dir(&self) -> String {
        self.inner.git_dir().to_string_lossy().into_owned()
    }

    /// The work tree, or `null` for a bare repository.
    #[napi(getter)]
    pub fn workdir(&self) -> Option<String> {
        self.inner
            .work_dir()
            .map(|path| path.to_string_lossy().into_owned())
    }

    /// Resolve a revision such as `HEAD~2`, `origin/main` or a commit prefix to an object id,
    /// or `null` when it names nothing.
    #[napi]
    pub async fn resolve(
        &self,
        revision: String,
    ) -> napi::Result<Either<Option<String>, GitFailure>> {
        let repo = self.inner.clone();
        blocking(move || {
            let repo = repo.to_thread_local();
            match repo.rev_parse_single(revision.as_str()) {
                Ok(id) => Ok(Some(id.to_string())),
                Err(error) if not_found(&error) => Ok(None),
                Err(error) => Err(error.into()),
            }
        })
        .await
    }

    /// Whether this is a shallow clone, whose history stops at commits whose parents are missing.
    #[napi]
    pub async fn is_shallow(&self) -> napi::Result<Either<bool, GitFailure>> {
        let repo = self.inner.clone();
        blocking(move || Ok(repo.to_thread_local().is_shallow()?)).await
    }

    #[napi]
    pub async fn head(&self) -> napi::Result<Either<Head, GitFailure>> {
        let repo = self.inner.clone();
        blocking(move || {
            let repo = repo.to_thread_local();
            let head = repo.head()?;
            Ok(Head {
                id: head.id().map(|id| id.to_string()),
                reference_name: head.referent_name().map(|name| name.as_bstr().to_string()),
            })
        })
        .await
    }

    /// The commit a revision resolves to, peeling tags.
    #[napi]
    pub async fn commit(&self, revision: String) -> napi::Result<Either<Commit, GitFailure>> {
        let repo = self.inner.clone();
        blocking(move || {
            let repo = repo.to_thread_local();
            to_commit(&peel_commit(&repo, &revision)?)
        })
        .await
    }

    /// Commits reachable from `options.from`: newest first by committer time, or in chain order
    /// when following first parents.
    #[napi]
    pub async fn log(&self, options: LogOptions) -> napi::Result<Either<Vec<Commit>, GitFailure>> {
        let repo = self.inner.clone();
        blocking(move || {
            let repo = repo.to_thread_local();
            walk(&repo, &options)?
                .map(|commit| to_commit(&commit?))
                .collect()
        })
        .await
    }

    /// The number of commits `log` would return, without loading them.
    #[napi]
    pub async fn count_commits(
        &self,
        options: LogOptions,
    ) -> napi::Result<Either<u32, GitFailure>> {
        let repo = self.inner.clone();
        blocking(move || {
            let repo = repo.to_thread_local();
            let mut count = 0u32;
            for commit in walk(&repo, &options)? {
                commit?;
                count += 1;
            }
            Ok(count)
        })
        .await
    }

    /// The best common ancestor of two revisions, or `null` when their histories are unrelated.
    #[napi]
    pub async fn merge_base(
        &self,
        one: String,
        two: String,
    ) -> napi::Result<Either<Option<String>, GitFailure>> {
        let repo = self.inner.clone();
        blocking(move || {
            let repo = repo.to_thread_local();
            let one = peel_commit(&repo, &one)?.id;
            let two = peel_commit(&repo, &two)?.id;
            Ok(repo.merge_base(one, two)?.map(|id| id.to_string()))
        })
        .await
    }

    /// Whether `ancestor` is reachable from `descendant`. A commit is its own ancestor.
    #[napi]
    pub async fn is_ancestor(
        &self,
        ancestor: String,
        descendant: String,
    ) -> napi::Result<Either<bool, GitFailure>> {
        let repo = self.inner.clone();
        blocking(move || {
            let repo = repo.to_thread_local();
            let ancestor = peel_commit(&repo, &ancestor)?.id;
            let descendant = peel_commit(&repo, &descendant)?.id;
            Ok(repo
                .merge_base(ancestor, descendant)?
                .is_some_and(|base| base == ancestor))
        })
        .await
    }

    /// The contents of the file at `path` in a revision's tree, or `null` when no file is there.
    #[napi]
    pub async fn read_file(
        &self,
        revision: String,
        path: String,
    ) -> napi::Result<Either<Option<Buffer>, GitFailure>> {
        let repo = self.inner.clone();
        blocking(move || {
            let repo = repo.to_thread_local();
            let tree = peel_commit(&repo, &revision)?.tree()?;
            let Some(entry) = tree.lookup_entry_by_path(&path)? else {
                return Ok(None);
            };
            if !entry.mode().is_blob() {
                return Err(failure(
                    GitErrorClass::Validation,
                    format!("{path:?} is not a file in {revision:?}"),
                ));
            }
            Ok(Some(entry.object()?.detach().data.into()))
        })
        .await
    }

    /// Paths whose entries differ between two revisions' trees, relative to the repository root
    /// and sorted: added, deleted or modified files, symlinks and submodules. A rename lists both
    /// paths.
    #[napi]
    pub async fn changed_files(
        &self,
        from: String,
        to: String,
    ) -> napi::Result<Either<Vec<String>, GitFailure>> {
        let repo = self.inner.clone();
        blocking(move || {
            let repo = repo.to_thread_local();
            let old = peel_commit(&repo, &from)?.tree()?;
            let new = peel_commit(&repo, &to)?.tree()?;
            // The default options track full paths and leave rename tracking off, so a rename is a
            // deletion and an addition, and no blob is read to compare contents.
            let changes = repo.diff_tree_to_tree(&old, &new, gix::diff::Options::default())?;
            let mut paths: Vec<String> = changes
                .iter()
                .filter(|change| !change.entry_mode().is_tree())
                .map(|change| change.location().to_string())
                .collect();
            paths.sort();
            paths.dedup();
            Ok(paths)
        })
        .await
    }

    /// Look up a reference by full or short name, or `null` when it does not exist.
    #[napi]
    pub async fn reference(
        &self,
        name: String,
    ) -> napi::Result<Either<Option<Reference>, GitFailure>> {
        let repo = self.inner.clone();
        blocking(move || {
            let repo = repo.to_thread_local();
            let Some(mut reference) = repo.try_find_reference(name.as_str())? else {
                return Ok(None);
            };
            // Peeling follows symbolic references in place, so read the name first.
            let name = reference.name().as_bstr().to_string();
            let symbolic_target = match reference.target() {
                gix::refs::TargetRef::Symbolic(target) => Some(target.as_bstr().to_string()),
                gix::refs::TargetRef::Object(_) => None,
            };
            let id = match reference.peel_to_id() {
                Ok(id) => Some(id.to_string()),
                Err(error) if not_found(&error) => None,
                Err(error) => return Err(error.into()),
            };
            Ok(Some(Reference {
                name,
                id,
                symbolic_target,
            }))
        })
        .await
    }
}
