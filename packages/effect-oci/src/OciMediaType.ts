/** OCI image manifest. */
export const OciManifest = "application/vnd.oci.image.manifest.v1+json";
/** OCI image index, a manifest per platform. */
export const OciIndex = "application/vnd.oci.image.index.v1+json";
/** OCI image config. */
export const OciConfig = "application/vnd.oci.image.config.v1+json";
/** An uncompressed tar layer, and the type ORAS gives files by default. */
export const OciLayerTar = "application/vnd.oci.image.layer.v1.tar";
/** A gzipped tar layer. */
export const OciLayerTarGzip = "application/vnd.oci.image.layer.v1.tar+gzip";
/** The empty JSON object `{}`, the config of artifacts that have none. */
export const OciEmpty = "application/vnd.oci.empty.v1+json";

/** Docker image manifest, schema 2. */
export const DockerManifest = "application/vnd.docker.distribution.manifest.v2+json";
/** Docker manifest list, a manifest per platform. */
export const DockerManifestList = "application/vnd.docker.distribution.manifest.list.v2+json";
/** Docker image config. */
export const DockerConfig = "application/vnd.docker.container.image.v1+json";
/** A gzipped tar layer in a Docker image. */
export const DockerLayerTarGzip = "application/vnd.docker.image.rootfs.diff.tar.gzip";

/** Helm chart config: Chart.yaml as JSON. */
export const HelmConfig = "application/vnd.cncf.helm.config.v1+json";
/** A packaged Helm chart. */
export const HelmChartContent = "application/vnd.cncf.helm.chart.content.v1.tar+gzip";

/** Every manifest type a registry may answer with. */
export const manifestTypes: ReadonlyArray<string> = [
    OciManifest,
    OciIndex,
    DockerManifest,
    DockerManifestList,
];

/** Whether `mediaType` lists a manifest per platform. */
export const isIndex = (mediaType: string): boolean =>
    mediaType === OciIndex || mediaType === DockerManifestList;

/** Whether `mediaType` is a single image manifest. */
export const isManifest = (mediaType: string): boolean =>
    mediaType === OciManifest || mediaType === DockerManifest;
