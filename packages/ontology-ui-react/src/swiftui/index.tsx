/**
 * The SwiftUI catalog (iOS): the standard elements rendered with SwiftUI through `@expo/ui`.
 * Tabs are a `TabView` (Liquid Glass on iOS 26), each tab a `NavigationStack` whose path is the
 * host's navigation stack, so pushes and swipe-back are native. Screens are inset-grouped
 * `List`s; rows get native swipe actions; controls are SwiftUI pickers, text fields and glass
 * buttons; sheets are `Form`s; charts are Swift Charts.
 *
 * The documents are the same ones the DOM and React Native catalogs render.
 */
import {
    BottomSheet,
    Button,
    Chart,
    Circle,
    ContentUnavailableView,
    Form,
    Group,
    HStack,
    Host,
    Image,
    List,
    NavigationDestination,
    NavigationStack,
    Picker,
    ProgressView,
    Section,
    Spacer,
    SwipeActions,
    TabView,
    Text,
    TextField,
    Toggle,
    VStack,
    ZStack,
} from "@expo/ui/swift-ui";
import {
    background,
    bold,
    buttonStyle,
    clipShape,
    controlSize,
    font,
    foregroundStyle,
    frame,
    lineLimit,
    listStyle,
    navigationBarTitleDisplayMode,
    navigationTitle,
    onAppear,
    padding,
    pickerStyle,
    tag,
    tint,
} from "@expo/ui/swift-ui/modifiers";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { Alert } from "react-native";
import {
    ActionFormProvider,
    FillContext,
    StackDepthContext,
    useFormField,
    useFormSubmit,
    useScreen,
    useSeedFormField,
} from "../host.js";
import { avatarColor, choiceOptions, formatValue, initials, numberText } from "../shared.js";
import type { Catalog, ElementProps, ScreenFrameProps, ShellProps } from "../host.js";
import type { CommandsValue, ElementsValue } from "@party-stack/ontology-ui";
import type { ComponentProps, ReactNode } from "react";

type SFSymbol = NonNullable<ComponentProps<typeof Image>["systemName"]>;

/** Semantic tones as system colors. */
const toneColor = (tone: unknown): string | undefined =>
    (
        { accent: "indigo", success: "green", warning: "orange", danger: "red", neutral: "gray" } as Record<
            string,
            string
        >
    )[typeof tone === "string" ? tone : ""];
/** Tinted backgrounds for badges, in light and dark mode alike. */
const softTones: Record<string, string> = {
    accent: "#5b5bd633",
    success: "#1f8a4c2e",
    warning: "#d977062e",
    danger: "#cc33402e",
    neutral: "#8e8e9326",
};
/** Whether a view is inside a `List` or `Form`, whose children are rows. */
const InListContext = createContext(false);
const textStyles = {
    largeTitle: "largeTitle",
    title: "title2",
    headline: "headline",
    body: "body",
    caption: "subheadline",
    mono: "caption",
} as const;

function Shell({ app, tab, stacks, selectTab, popTo, renderScreen }: ShellProps) {
    // A `TabView` keeps every tab mounted: open a tab's screens, and their queries, only once
    // it has been shown.
    const [visited, setVisited] = useState<ReadonlySet<string>>(() => new Set([tab]));
    if (!visited.has(tab)) setVisited(new Set([...visited, tab]));
    return (
        <Host style={{ flex: 1 }}>
            <TabView selection={tab} onSelectionChange={selectTab}>
                {app.tabs.map((t) => {
                    const stack = stacks[t.screen];
                    return (
                        <TabView.Tab
                            key={t.screen}
                            value={t.screen}
                            label={t.label}
                            {...(t.icon ? { systemImage: t.icon as SFSymbol } : {})}
                        >
                            {stack && visited.has(t.screen) ? (
                                <NavigationStack
                                    path={stack.slice(1).map((entry) => entry.key)}
                                    onPathChange={(path) => {
                                        if (path.length < stack.length - 1) popTo(t.screen, path.length + 1);
                                    }}
                                >
                                    <StackDepthContext.Provider value={0}>
                                        {renderScreen(stack[0]!)}
                                    </StackDepthContext.Provider>
                                    {stack.slice(1).map((entry, index) => (
                                        <NavigationDestination key={entry.key} value={entry.key}>
                                            <StackDepthContext.Provider value={index + 1}>
                                                {renderScreen(entry)}
                                            </StackDepthContext.Provider>
                                        </NavigationDestination>
                                    ))}
                                </NavigationStack>
                            ) : (
                                <Text>{""}</Text>
                            )}
                        </TabView.Tab>
                    );
                })}
            </TabView>
        </Host>
    );
}

/**
 * Sheets register here and the frame presents them, outside the screen's list: a `List` realizes
 * rows lazily, so a sheet declared after many rows would never be created.
 */
const SheetsContext = createContext<Map<string, { title: string; children: ReactNode }> | undefined>(
    undefined
);

function ScreenFrame({ title, canGoBack, error, dismissError, children }: ScreenFrameProps) {
    const { snapshot, instance } = useScreen();
    // A failed action shows as a native alert.
    useEffect(() => {
        if (!error) return;
        console.warn(`[ontology-ui] ${error}`);
        Alert.alert("That didn't work", error, [{ text: "OK", onPress: dismissError }]);
    }, [error, dismissError]);
    const [sheets] = useState(() => new Map<string, { title: string; children: ReactNode }>());
    return (
        <Group
            modifiers={[
                navigationTitle(title ?? ""),
                navigationBarTitleDisplayMode(canGoBack ? "inline" : "large"),
            ]}
        >
            <SheetsContext.Provider value={sheets}>{children}</SheetsContext.Provider>
            {[...sheets].map(([id, sheet]) => (
                <BottomSheet
                    key={id}
                    isPresented={snapshot.sheet === id}
                    onIsPresentedChange={(presented) => {
                        if (!presented) instance.closeSheet();
                    }}
                >
                    <NavigationStack>
                        <Form
                            modifiers={[
                                navigationTitle(sheet.title),
                                navigationBarTitleDisplayMode("inline"),
                            ]}
                        >
                            <InListContext.Provider value={true}>{sheet.children}</InListContext.Provider>
                        </Form>
                    </NavigationStack>
                </BottomSheet>
            ))}
        </Group>
    );
}

/** A screen's scrolling container: an inset-grouped list. */
function Screen({ children }: { readonly children: ReactNode }) {
    return (
        <List modifiers={[listStyle("insetGrouped")]}>
            <InListContext.Provider value={true}>
                <FillContext.Provider value={false}>{children}</FillContext.Provider>
            </InListContext.Provider>
        </List>
    );
}

function Stack({ props, children }: ElementProps) {
    const fill = useContext(FillContext);
    const inList = useContext(InListContext);
    const vertical = props.direction !== "horizontal";
    if (fill && vertical && !inList) return <Screen>{children}</Screen>;
    // In a list, a vertical stack's children are rows of their own.
    if (vertical && inList) return <>{children}</>;
    const spacing = props.gap as number | undefined;
    const content = <FillContext.Provider value={false}>{children}</FillContext.Provider>;
    // Wrapping rows of controls read better stacked on a phone.
    if (vertical || props.wrap)
        return (
            <VStack alignment="leading" {...(spacing !== undefined ? { spacing } : { spacing: 10 })}>
                {content}
            </VStack>
        );
    return (
        <HStack {...(spacing !== undefined ? { spacing } : {})}>
            {props.justify === "between" ? (
                <>
                    {Array.isArray(children) ? children[0] : children}
                    <Spacer />
                    {Array.isArray(children) ? children.slice(1) : null}
                </>
            ) : (
                content
            )}
        </HStack>
    );
}

const Pressable = ({
    press,
    run,
    children,
}: {
    press: CommandsValue | undefined;
    run: ElementProps["run"];
    children: ReactNode;
}) =>
    press ? (
        <Button onPress={() => run(press)} modifiers={[foregroundStyle("primary")]}>
            {children as never}
        </Button>
    ) : (
        <>{children}</>
    );

function Avatar({ name, size }: { readonly name: string; readonly size: number }) {
    return (
        <ZStack>
            <Circle modifiers={[foregroundStyle(avatarColor(name)), frame({ width: size, height: size })]} />
            <Text modifiers={[font({ size: size * 0.38, weight: "semibold" }), foregroundStyle("white")]}>
                {initials(name)}
            </Text>
        </ZStack>
    );
}

const components: Catalog["components"] = {
    stack: Stack,
    scroll: ({ children }) => {
        const inList = useContext(InListContext);
        return inList ? <>{children}</> : <Screen>{children}</Screen>;
    },
    // A grid's cells are rows, which is how iOS lists show a few figures.
    grid: ({ children }) => <>{children}</>,
    section: ({ props, children, render }) => {
        const inList = useContext(InListContext);
        const trailing = render(props.trailing as ElementsValue | undefined);
        if (!inList)
            return (
                <VStack alignment="leading">
                    <Text modifiers={[font({ textStyle: "headline" })]}>{props.title}</Text>
                    {children}
                </VStack>
            );
        return (
            <Section title={String(props.title ?? "")}>
                {trailing}
                {children}
            </Section>
        );
    },
    card: ({ props, children, run }) => (
        <Pressable press={props.press as CommandsValue | undefined} run={run}>
            {children}
        </Pressable>
    ),
    text: ({ props }) => {
        const tone =
            toneColor(props.tone) ??
            (props.variant === "caption" || props.variant === "mono" ? "secondary" : undefined);
        return (
            <Text
                modifiers={[
                    font({
                        textStyle: textStyles[(props.variant as keyof typeof textStyles) ?? "body"] ?? "body",
                        ...(props.variant === "mono" ? { design: "monospaced" as const } : {}),
                    }),
                    ...(tone ? [foregroundStyle(tone)] : []),
                    ...(props.lines ? [lineLimit(props.lines as number)] : []),
                ]}
            >
                {formatValue(props.value, props.format)}
            </Text>
        );
    },
    badge: ({ props }) => {
        if (props.label === undefined || props.label === null) return null;
        const tone = typeof props.tone === "string" ? props.tone : "neutral";
        return (
            <Text
                modifiers={[
                    font({ textStyle: "caption", weight: "semibold" }),
                    foregroundStyle(toneColor(tone) ?? "gray"),
                    padding({ horizontal: 8, vertical: 3 }),
                    background(softTones[tone] ?? softTones.neutral!),
                    clipShape("capsule"),
                ]}
            >
                {String(props.label)}
            </Text>
        );
    },
    avatar: ({ props }) => (
        <Avatar
            name={typeof props.name === "string" ? props.name : ""}
            size={{ small: 28, medium: 36, large: 52 }[(props.size as "small") ?? "medium"] ?? 36}
        />
    ),
    stat: ({ props, run }) => (
        <Pressable press={props.press as CommandsValue | undefined} run={run}>
            <HStack>
                <VStack alignment="leading" spacing={2}>
                    <Text modifiers={[font({ textStyle: "subheadline" }), foregroundStyle("secondary")]}>
                        {props.label}
                    </Text>
                    {props.caption ? (
                        <Text modifiers={[font({ textStyle: "caption" }), foregroundStyle("secondary")]}>
                            {props.caption}
                        </Text>
                    ) : null}
                </VStack>
                <Spacer />
                <Text
                    modifiers={[
                        font({ textStyle: "title", weight: "bold", design: "rounded" }),
                        ...(toneColor(props.tone) ? [foregroundStyle(toneColor(props.tone)!)] : []),
                    ]}
                >
                    {numberText(props.value ?? "—")}
                </Text>
            </HStack>
        </Pressable>
    ),
    progress: ({ props }) => (
        <ProgressView value={Math.max(0, Math.min(1, Number(props.value ?? 0)))}>
            {props.label ? <Text>{props.label}</Text> : null}
        </ProgressView>
    ),
    barChart: ({ props, resolveSlot }) => {
        const items = (props.items as Record<string, unknown>[] | undefined) ?? [];
        const as = props.as as string;
        const data = items.map((item) => {
            const bar = resolveSlot(props.bar as ElementsValue, { [as]: item });
            return {
                x: String(bar.label ?? "None"),
                y: Number(bar.value ?? 0),
                ...(toneColor(bar.tone) ? { color: toneColor(bar.tone)! } : { color: "indigo" }),
            };
        });
        return <Chart type="bar" data={data} style={{ height: 200 }} modifiers={[frame({ height: 200 })]} />;
    },
    bar: () => null,
    empty: ({ props }) => (
        <ContentUnavailableView
            title={String(props.title ?? "")}
            systemImage="tray"
            {...(props.message ? { description: String(props.message) } : {})}
        />
    ),
    list: SwiftList,
    listItem: ListItem,
    swipeAction: ({ props, run }) => (
        <Button
            label={String(props.label ?? "")}
            {...(props.tone === "danger" ? { role: "destructive" as const } : {})}
            onPress={() => run(props.press as CommandsValue)}
            modifiers={toneColor(props.tone) ? [tint(toneColor(props.tone)!)] : []}
        />
    ),
    button: ({ props, run }) => (
        <Button
            label={String(props.label ?? "")}
            onPress={() => run(props.press as CommandsValue)}
            modifiers={[
                buttonStyle(props.variant === "primary" ? "glassProminent" : "glass"),
                controlSize("regular"),
                ...(toneColor(props.tone) ? [tint(toneColor(props.tone)!)] : []),
            ]}
        />
    ),
    textInput: SearchField,
    segmented: ({ props, set }) => (
        <Picker
            selection={props.bind as string}
            onSelectionChange={(value: string) => set("bind", value)}
            modifiers={[pickerStyle("segmented")]}
        >
            {(props.options as { value: string; label: string }[]).map((option) => (
                <Text key={option.value} modifiers={[tag(option.value)]}>
                    {option.label}
                </Text>
            ))}
        </Picker>
    ),
    toggle: ({ props, set }) => (
        <Toggle
            isOn={props.bind === true}
            label={String(props.label ?? "")}
            onIsOnChange={(value) => set("bind", value)}
        />
    ),
    sheet: SwiftSheet,
    actionForm: ({ props, children, locals }) => (
        <ActionFormProvider props={props}>
            <SwiftForm label={props.submitLabel as string} locals={locals}>
                {children}
            </SwiftForm>
        </ActionFormProvider>
    ),
    textField: SwiftTextField,
    choiceField: SwiftChoiceField,
    option: () => null,
    hero: ({ props, render }) => (
        <HStack spacing={14}>
            {render(props.leading as ElementsValue | undefined)}
            <VStack alignment="leading" spacing={3}>
                <Text modifiers={[font({ textStyle: "title2", weight: "bold" })]}>{props.title}</Text>
                {props.subtitle ? (
                    <Text modifiers={[font({ textStyle: "subheadline" }), foregroundStyle("secondary")]}>
                        {props.subtitle}
                    </Text>
                ) : null}
            </VStack>
            <Spacer />
            {render(props.trailing as ElementsValue | undefined)}
        </HStack>
    ),
    island: ({ props }) => (
        <VStack
            spacing={6}
            modifiers={[frame({ maxWidth: 10_000, minHeight: (props.height as number | undefined) ?? 120 })]}
        >
            <Image systemName="square.dashed" size={28} color="gray" />
            <Text modifiers={[font({ textStyle: "headline" })]}>{props.title}</Text>
            <Text
                modifiers={[
                    font({ textStyle: "caption", design: "monospaced" }),
                    foregroundStyle("secondary"),
                ]}
            >
                {`island · ${String(props.src)}`}
            </Text>
        </VStack>
    ),
};

function SwiftList({ props, render }: ElementProps) {
    const inList = useContext(InListContext);
    const { instance } = useScreen();
    const items = (props.items as Record<string, unknown>[] | undefined) ?? [];
    const as = props.as as string;
    const key = props.key as string;
    const query = props.query as string | undefined;
    const pageSize = (props.pageSize as number | undefined) ?? 50;
    const loadMore = () => {
        const limit = query ? instance.queries().find((q) => q.name === query)?.query.page?.limit : undefined;
        if (query && limit !== undefined && items.length >= limit) instance.loadMore(query, pageSize);
    };
    const rows =
        !items.length && props.empty
            ? render(props.empty as ElementsValue)
            : items.map((item, index) => (
                  <Group
                      key={String(item[key] ?? index)}
                      {...(index === items.length - 1 ? { modifiers: [onAppear(loadMore)] } : {})}
                  >
                      {render(props.row as ElementsValue, { [as]: item })}
                  </Group>
              ));
    if (inList) return <>{rows}</>;
    return <Screen>{rows}</Screen>;
}

function ListItem({ props, render, run }: ElementProps) {
    const press = props.press as CommandsValue | undefined;
    const leading = props.swipeLeading as ElementsValue | undefined;
    const trailing = props.swipeTrailing as ElementsValue | undefined;
    const row = (
        <HStack spacing={12}>
            {render(props.leading as ElementsValue | undefined)}
            <VStack alignment="leading" spacing={2}>
                <Text modifiers={[lineLimit(1)]}>{props.title}</Text>
                {props.subtitle ? (
                    <Text
                        modifiers={[
                            font({ textStyle: "subheadline" }),
                            foregroundStyle("secondary"),
                            lineLimit(1),
                        ]}
                    >
                        {props.subtitle}
                    </Text>
                ) : null}
            </VStack>
            <Spacer />
            {render(props.trailing as ElementsValue | undefined)}
            {press ? <Image systemName="chevron.right" size={12} color="gray" /> : null}
        </HStack>
    );
    const content = (
        <Pressable press={press} run={run}>
            {row}
        </Pressable>
    );
    if (!leading && !trailing) return content;
    return (
        <SwipeActions>
            {content}
            {leading ? <SwipeActions.Actions edge="leading">{render(leading)}</SwipeActions.Actions> : null}
            {trailing ? (
                <SwipeActions.Actions edge="trailing">{render(trailing)}</SwipeActions.Actions>
            ) : null}
        </SwipeActions>
    );
}

/** The host owns the text while it is edited; the bound state changes as typing pauses. */
function SearchField({ props, set }: ElementProps) {
    const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    useEffect(() => () => clearTimeout(timer.current), []);
    return (
        <HStack spacing={8}>
            <Image systemName="magnifyingglass" size={15} color="gray" />
            <TextField
                placeholder={String(props.placeholder ?? "Search")}
                onTextChange={(value) => {
                    if (props.commit === "submit") return;
                    clearTimeout(timer.current);
                    timer.current = setTimeout(() => set("bind", value), 250);
                }}
            />
        </HStack>
    );
}

function SwiftSheet({ id, props, children }: ElementProps) {
    // Registered during render, presented by the screen frame.
    useContext(SheetsContext)?.set(id, { title: String(props.title ?? ""), children });
    return null;
}

function SwiftForm({
    label,
    locals,
    children,
}: {
    readonly label: string;
    readonly locals: Readonly<Record<string, unknown>>;
    readonly children: ReactNode;
}) {
    const submit = useFormSubmit(locals);
    const inList = useContext(InListContext);
    const body = (
        <>
            <Section>{children}</Section>
            <Section>
                <Button
                    label={label}
                    onPress={() => void submit()}
                    modifiers={[buttonStyle("glassProminent"), bold()]}
                />
            </Section>
        </>
    );
    return inList ? body : <Form>{body}</Form>;
}

function SwiftTextField({ props }: ElementProps) {
    const parameter = props.parameter as string;
    useSeedFormField(parameter, props.initial);
    const [value, setValue] = useFormField(parameter, props.initial);
    const [initial] = useState(() => String(value ?? ""));
    initial;
    return (
        <TextField
            placeholder={String(props.placeholder ?? props.label ?? "")}
            {...(props.multiline ? { axis: "vertical" as const } : {})}
            onTextChange={(text) => setValue(text)}
        />
    );
}

function SwiftChoiceField({ props, resolveSlot }: ElementProps) {
    const parameter = props.parameter as string;
    useSeedFormField(parameter, props.initial);
    const [value, setValue] = useFormField(parameter, props.initial);
    const options = choiceOptions(props, resolveSlot);
    const selected = options.findIndex((option) => option.value === value);
    return (
        <Picker
            label={String(props.label ?? "")}
            selection={selected}
            onSelectionChange={(index: number) => setValue(index < 0 ? undefined : options[index]?.value)}
            modifiers={[pickerStyle("menu")]}
        >
            <Text modifiers={[tag(-1)]}>None</Text>
            {options.map((option, index) => (
                <Text key={index} modifiers={[tag(index)]}>
                    {option.label}
                </Text>
            ))}
        </Picker>
    );
}

export const swiftUICatalog: Catalog = {
    name: "swiftui",
    compatibilityDate: "2026-12-01",
    components,
    Shell,
    ScreenFrame,
    Unknown: ({ type }) => <Text modifiers={[foregroundStyle("red")]}>{`Unsupported element: ${type}`}</Text>,
    Loading: () => <ProgressView />,
    ErrorView: ({ error }) => (
        <ContentUnavailableView
            title={error.kind === "NotFound" ? "Not found" : "Couldn't load this"}
            systemImage={error.kind === "NotFound" ? "questionmark.folder" : "exclamationmark.triangle"}
            description={error.message}
        />
    ),
};
