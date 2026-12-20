import { expect, test } from "vite-plus/test";
import { demandAttribution, transformDemandAttribution } from "./index.js";

test("instruments named query hooks and DOM ownership without changing query arguments", async () => {
    const source = `import { useLiveQuery as useRows } from '@party-stack/ontology-react';
      export function List({ collection }) {
        const result = useRows({ query: q => q.from({ collection }) });
        return <><section>{result.data.map(row => <span key={row.id}>{row.id}</span>)}</section></>;
      }`;
    const result = await transformDemandAttribution(source, "List.tsx");
    expect(result?.code).toContain('usePartyStackDemandOwner("List", "List.tsx:2")');
    expect(result?.code).toContain("usePartyStackDemandQuery(_demandOwner, useRows(");
    expect(result?.code.match(/data-ps-demand-owner=/g)).toHaveLength(2);
    expect(result?.map).toBeDefined();
    expect(await transformDemandAttribution(result!.code, "List.tsx")).toBeNull();
});

test("supports distinct component scopes and avoids custom hooks or shadowed imports", async () => {
    const result = await transformDemandAttribution(
        `import { useLiveQuery } from '@party-stack/ontology-react';
      const First = () => <div>{useLiveQuery({ query }).data.length}</div>;
      function Second() { const q = useLiveQuery({ query }); return <aside /> }
      function useCustom() { return useLiveQuery({ query }); }
      function Shadow(useLiveQuery) { return <div>{useLiveQuery()}</div> }`,
        "App.tsx"
    );
    expect(result?.code.match(/usePartyStackDemandQuery\(/g)).toHaveLength(2);
    expect(result?.code).toContain('"First"');
    expect(result?.code).toContain('"Second"');
    expect(result?.code).toContain("return useLiveQuery({");
    expect(demandAttribution().apply).toBe("serve");
});

test("tracks committed fragments through aliases, defaults, optional props and memo", async () => {
    const source = `import type {FragmentData as Data} from '@party-stack/ontology/query';
        import {useLiveSuspenseQuery as useNotes} from '@party-stack/ontology-react';
        type Preview = Data<typeof notePreview>;
        interface CardProps { note: Preview; menu?: Data<typeof menu>; title:string }
        const Card = memo(function Card({note: row, menu = makeMenu(), title}: CardProps) {
            const {data} = useNotes(query);
            return <section>{title}{row.id}</section>;
        });
        const Child = ({row}: {row: Data<typeof preview>}) => <p>{row.title}</p>;
        const Header = (props: CardProps) => <h1>{props.note.title}</h1>;
        function useNamed({note}: CardProps) { return note; }
        function Ordinary({title}: CardProps) { return <div>{title}</div> }
    `;
    const result = await transformDemandAttribution(source, "Preview.tsx");
    expect(result?.code).toContain("usePartyStackDemandFragment(_demandOwner, row)");
    expect(result?.code).toContain("usePartyStackDemandFragment(_demandOwner, menu)");
    expect(result?.code).toContain("usePartyStackDemandQuery(_demandOwner, useNotes(query))");
    expect(result?.code).toContain('props, "note"');
    expect(result?.code.match(/makeMenu\(\)/g)).toHaveLength(1);
    expect(result?.code.match(/usePartyStackDemandOwner\(/g)).toHaveLength(3);
    expect(result?.code.match(/usePartyStackDemandFragment\(/g)).toHaveLength(5);
    expect(result?.code.match(/data-ps-demand-owner=/g)).toHaveLength(3);
    expect(await transformDemandAttribution(result!.code, "Preview.tsx")).toBeNull();
});

test("tracks subscribed fragment props without invoking the reference", async () => {
    const source = `import { type FragmentRef as CardRef, useFragment, type ListFragmentRef } from '@party-stack/ontology-react';
    function Card({title, tasks: list}:{title: CardRef<{title:string}>; tasks: ListFragmentRef<Task>}) {
        const {data}=useFragment(title);
        return <p>{data.title}</p>
    }`;
    const result = await transformDemandAttribution(source, "Card.tsx");
    expect(result?.code).toContain("usePartyStackDemandFragment(_demandOwner, title)");
    expect(result?.code).toContain("usePartyStackDemandFragment(_demandOwner, list)");
    expect(result?.code).not.toContain("getSnapshot");
});

test("leaves unrelated types, third party hooks and unused fragments untouched", async () => {
    for (const code of [
        "import type {FragmentData} from 'elsewhere'; function Card({row}:{row:FragmentData<X>}) {return <p/>}",
        "import {useLiveQuery} from 'another-query-library'; function Card(){useLiveQuery(x);return <p/>}",
        "import type {FragmentData} from '@party-stack/ontology/query'; type F = FragmentData<X>;",
    ])
        expect(await transformDemandAttribution(code, "Other.tsx")).toBeNull();
});
