/**
 * The React Native catalog: the same element types as the DOM catalog, rendered with native
 * components. Lists are FlatLists that page their query, swipe actions use gesture-handler,
 * sheets are native modals and navigation animates with LayoutAnimation.
 */
import { createContext, useContext, useEffect, useRef, useState } from "react";
import {
    ActivityIndicator,
    Alert,
    FlatList,
    LayoutAnimation,
    Modal,
    Pressable,
    ScrollView,
    StyleSheet,
    Text,
    TextInput,
    View,
    useColorScheme,
} from "react-native";
import { GestureHandlerRootView, Swipeable } from "react-native-gesture-handler";
import { SafeAreaProvider, useSafeAreaInsets } from "react-native-safe-area-context";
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
import type { ReactNode } from "react";
import type { TextStyle, ViewStyle } from "react-native";

interface Theme {
    readonly bg: string;
    readonly surface: string;
    readonly sunken: string;
    readonly border: string;
    readonly text: string;
    readonly muted: string;
    readonly faint: string;
    readonly tones: Readonly<Record<string, { fg: string; bg: string }>>;
}
const light: Theme = {
    bg: "#f2f2f7",
    surface: "#ffffff",
    sunken: "#ececf0",
    border: "#e2e2e8",
    text: "#17171c",
    muted: "#6b6b76",
    faint: "#a0a0aa",
    tones: {
        neutral: { fg: "#6b6b76", bg: "#ececf0" },
        accent: { fg: "#5b5bd6", bg: "#ededfc" },
        success: { fg: "#1f8a4c", bg: "#e3f5ea" },
        warning: { fg: "#b2610f", bg: "#fcefdc" },
        danger: { fg: "#cc3340", bg: "#fde8ea" },
    },
};
const dark: Theme = {
    bg: "#000000",
    surface: "#1c1c1e",
    sunken: "#2c2c2e",
    border: "#38383a",
    text: "#f2f2f7",
    muted: "#9b9ba6",
    faint: "#6b6b76",
    tones: {
        neutral: { fg: "#9b9ba6", bg: "#2c2c2e" },
        accent: { fg: "#8b8bf0", bg: "#25254a" },
        success: { fg: "#4cc27d", bg: "#173323" },
        warning: { fg: "#f0a54a", bg: "#3a2a14" },
        danger: { fg: "#f0707b", bg: "#3d1a1e" },
    },
};
const ThemeContext = createContext(light);
const useTheme = () => useContext(ThemeContext);
const toneOf = (theme: Theme, tone: unknown) =>
    theme.tones[typeof tone === "string" ? tone : "neutral"] ?? theme.tones.neutral!;
/** Lists inside a scroll render their rows inline. */
const InScrollContext = createContext(false);

function Shell(props: ShellProps) {
    const scheme = useColorScheme();
    const theme = scheme === "dark" ? dark : light;
    return (
        <GestureHandlerRootView style={{ flex: 1 }}>
            <SafeAreaProvider>
                <ThemeContext.Provider value={theme}>
                    <ShellBody {...props} />
                </ThemeContext.Provider>
            </SafeAreaProvider>
        </GestureHandlerRootView>
    );
}
function ShellBody({ app, tab, stack, selectTab, renderScreen }: ShellProps) {
    const theme = useTheme();
    const insets = useSafeAreaInsets();
    return (
        <View style={{ flex: 1, backgroundColor: theme.bg }}>
            <View style={{ flex: 1 }}>
                {stack.map((entry, depth) => (
                    <View
                        key={entry.key}
                        style={[
                            StyleSheet.absoluteFill,
                            { display: depth === stack.length - 1 ? "flex" : "none", paddingTop: insets.top },
                        ]}
                    >
                        <StackDepthContext.Provider value={depth}>
                            {renderScreen(entry)}
                        </StackDepthContext.Provider>
                    </View>
                ))}
            </View>
            <View
                style={{
                    flexDirection: "row",
                    borderTopWidth: StyleSheet.hairlineWidth,
                    borderTopColor: theme.border,
                    backgroundColor: theme.surface,
                    paddingBottom: insets.bottom,
                }}
            >
                {app.tabs.map((t) => (
                    <Pressable
                        key={t.screen}
                        accessibilityRole="tab"
                        accessibilityState={{ selected: t.screen === tab }}
                        onPress={() => selectTab(t.screen)}
                        style={{ flex: 1, alignItems: "center", paddingVertical: 10, gap: 3 }}
                    >
                        <View
                            style={{
                                width: 22,
                                height: 4,
                                borderRadius: 2,
                                backgroundColor: t.screen === tab ? theme.tones.accent!.fg : "transparent",
                            }}
                        />
                        <Text
                            style={{
                                fontSize: 12,
                                fontWeight: "600",
                                color: t.screen === tab ? theme.tones.accent!.fg : theme.muted,
                            }}
                        >
                            {t.label}
                        </Text>
                    </Pressable>
                ))}
            </View>
        </View>
    );
}

function ScreenFrame({
    title,
    canGoBack,
    back,
    loading,
    running,
    error,
    dismissError,
    children,
}: ScreenFrameProps) {
    const theme = useTheme();
    return (
        <View style={{ flex: 1 }}>
            <View
                style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 8,
                    paddingHorizontal: 16,
                    height: 48,
                }}
            >
                {canGoBack ? (
                    <Pressable
                        accessibilityRole="button"
                        accessibilityLabel="Back"
                        onPress={back}
                        hitSlop={12}
                    >
                        <Text style={{ fontSize: 28, color: theme.tones.accent!.fg, marginTop: -4 }}>‹</Text>
                    </Pressable>
                ) : null}
                <Text
                    style={{ flex: 1, fontSize: canGoBack ? 17 : 28, fontWeight: "700", color: theme.text }}
                    numberOfLines={1}
                >
                    {title}
                </Text>
                {loading || running ? (
                    <Text style={{ color: theme.faint, fontSize: 12 }}>
                        {running ? "Saving…" : "Loading…"}
                    </Text>
                ) : null}
            </View>
            {error ? (
                <Pressable
                    onPress={dismissError}
                    style={{
                        margin: 12,
                        padding: 10,
                        borderRadius: 10,
                        backgroundColor: theme.tones.danger!.bg,
                    }}
                >
                    <Text style={{ color: theme.tones.danger!.fg }}>{error}</Text>
                </Pressable>
            ) : null}
            <View style={{ flex: 1 }}>{children}</View>
        </View>
    );
}

const T = ({
    style,
    ...props
}: {
    style?: TextStyle | TextStyle[];
    children?: ReactNode;
    numberOfLines?: number;
}) => {
    const theme = useTheme();
    return (
        <Text
            {...props}
            style={[
                { color: theme.text, fontSize: 15 },
                ...(Array.isArray(style) ? style : style ? [style] : []),
            ]}
        />
    );
};

const textVariants: Record<string, TextStyle> = {
    largeTitle: { fontSize: 28, fontWeight: "700" },
    title: { fontSize: 20, fontWeight: "600" },
    headline: { fontWeight: "600" },
    body: {},
    caption: { fontSize: 13 },
    mono: { fontSize: 12, fontFamily: "Menlo" },
};

function Card({ props, children, run, preload }: ElementProps) {
    const theme = useTheme();
    const press = props.press as CommandsValue | undefined;
    const style: ViewStyle = {
        backgroundColor: theme.surface,
        borderRadius: 14,
        padding: (props.padding as number | undefined) ?? 0,
        overflow: "hidden",
    };
    return press ? (
        <Pressable style={style} onPress={() => run(press)} onPressIn={() => preload(press)}>
            {children}
        </Pressable>
    ) : (
        <View style={style}>{children}</View>
    );
}

const components: Catalog["components"] = {
    stack: Stack,
    grid: ({ props, children }) => (
        <View
            style={{ flexDirection: "row", flexWrap: "wrap", gap: (props.gap as number | undefined) ?? 12 }}
        >
            {(Array.isArray(children) ? children : [children]).map((child, index) => (
                <View
                    key={index}
                    style={{
                        flexGrow: 1,
                        flexBasis: Math.min(((props.minColumnWidth as number | undefined) ?? 160) * 0.9, 340),
                    }}
                >
                    {child}
                </View>
            ))}
        </View>
    ),
    scroll: ({ props, children }) => (
        <ScrollView
            contentContainerStyle={{
                padding: (props.padding as number | undefined) ?? 16,
                gap: (props.gap as number | undefined) ?? 20,
            }}
        >
            <InScrollContext.Provider value={true}>{children}</InScrollContext.Provider>
        </ScrollView>
    ),
    section: ({ props, children, render }) => {
        const theme = useTheme();
        return (
            <View style={{ gap: 8 }}>
                <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                    <Text
                        style={{
                            fontSize: 13,
                            fontWeight: "600",
                            color: theme.muted,
                            textTransform: "uppercase",
                            letterSpacing: 0.5,
                        }}
                    >
                        {props.title}
                    </Text>
                    {render(props.trailing as ElementsValue | undefined)}
                </View>
                {children}
            </View>
        );
    },
    card: Card,
    text: ({ props }) => {
        const theme = useTheme();
        const tone = props.tone
            ? toneOf(theme, props.tone).fg
            : props.variant === "caption"
              ? theme.muted
              : theme.text;
        return (
            <T
                numberOfLines={props.lines as number | undefined}
                style={[textVariants[(props.variant as string) ?? "body"] ?? {}, { color: tone }]}
            >
                {formatValue(props.value, props.format)}
            </T>
        );
    },
    badge: ({ props }) => {
        const theme = useTheme();
        if (props.label === undefined || props.label === null) return null;
        const tone = toneOf(theme, props.tone);
        return (
            <View
                style={{
                    backgroundColor: tone.bg,
                    borderRadius: 999,
                    paddingHorizontal: 8,
                    paddingVertical: 2,
                }}
            >
                <Text style={{ color: tone.fg, fontSize: 12, fontWeight: "600" }}>{String(props.label)}</Text>
            </View>
        );
    },
    avatar: ({ props }) => {
        const size = { small: 26, medium: 34, large: 48 }[(props.size as "small") ?? "medium"] ?? 34;
        const name = typeof props.name === "string" ? props.name : "";
        return (
            <View
                style={{
                    width: size,
                    height: size,
                    borderRadius: size / 2,
                    backgroundColor: (props.color as string | undefined) ?? avatarColor(name),
                    alignItems: "center",
                    justifyContent: "center",
                }}
            >
                <Text style={{ color: "white", fontWeight: "700", fontSize: size * 0.38 }}>
                    {initials(name)}
                </Text>
            </View>
        );
    },
    stat: ({ props, run, preload }) => {
        const theme = useTheme();
        const press = props.press as CommandsValue | undefined;
        return (
            <Pressable
                disabled={!press}
                onPress={() => run(press)}
                onPressIn={() => preload(press)}
                style={{ backgroundColor: theme.surface, borderRadius: 14, padding: 14, gap: 2 }}
            >
                <Text style={{ color: theme.muted, fontSize: 13, fontWeight: "500" }}>{props.label}</Text>
                <Text
                    style={{
                        fontSize: 26,
                        fontWeight: "700",
                        color: props.tone ? toneOf(theme, props.tone).fg : theme.text,
                    }}
                >
                    {numberText(props.value ?? "—")}
                </Text>
                {props.caption ? (
                    <Text style={{ color: theme.muted, fontSize: 12 }}>{props.caption}</Text>
                ) : null}
            </Pressable>
        );
    },
    progress: ({ props }) => {
        const theme = useTheme();
        const value = Math.max(0, Math.min(1, Number(props.value ?? 0)));
        return (
            <View style={{ gap: 6 }}>
                {props.label ? <Text style={{ color: theme.muted, fontSize: 13 }}>{props.label}</Text> : null}
                <View
                    style={{ height: 6, borderRadius: 3, backgroundColor: theme.sunken, overflow: "hidden" }}
                >
                    <View
                        style={{
                            width: `${value * 100}%`,
                            height: 6,
                            backgroundColor: theme.tones.accent!.fg,
                        }}
                    />
                </View>
            </View>
        );
    },
    barChart: ({ props, render, resolveSlot }) => {
        const items = (props.items as Record<string, unknown>[] | undefined) ?? [];
        const as = props.as as string;
        const max = Math.max(
            1,
            ...items.map((item) => Number(resolveSlot(props.bar as ElementsValue, { [as]: item }).value ?? 0))
        );
        return (
            <View style={{ gap: 8 }}>
                <BarScale.Provider value={max}>
                    {items.map((item, index) => (
                        <View key={index}>{render(props.bar as ElementsValue, { [as]: item })}</View>
                    ))}
                </BarScale.Provider>
            </View>
        );
    },
    bar: ({ props, run, preload }) => {
        const theme = useTheme();
        const max = useContext(BarScale);
        const value = Number(props.value ?? 0);
        const press = props.press as CommandsValue | undefined;
        return (
            <Pressable
                disabled={!press}
                onPress={() => run(press)}
                onPressIn={() => preload(press)}
                style={{ flexDirection: "row", alignItems: "center", gap: 10 }}
            >
                <Text numberOfLines={1} style={{ width: 96, color: theme.muted, fontSize: 13 }}>
                    {(props.label as string | undefined) ?? "None"}
                </Text>
                <View
                    style={{
                        flex: 1,
                        height: 16,
                        borderRadius: 5,
                        backgroundColor: theme.sunken,
                        overflow: "hidden",
                    }}
                >
                    <View
                        style={{
                            width: `${(value / max) * 100}%`,
                            height: 16,
                            borderRadius: 5,
                            opacity: 0.85,
                            backgroundColor: props.tone
                                ? toneOf(theme, props.tone).fg
                                : theme.tones.accent!.fg,
                        }}
                    />
                </View>
                <Text
                    style={{
                        width: 44,
                        textAlign: "right",
                        fontWeight: "600",
                        color: theme.text,
                        fontVariant: ["tabular-nums"],
                    }}
                >
                    {numberText(value)}
                </Text>
            </Pressable>
        );
    },
    empty: ({ props }) => {
        const theme = useTheme();
        return (
            <View style={{ padding: 32, alignItems: "center", gap: 4 }}>
                <Text style={{ fontWeight: "600", color: theme.text }}>{props.title}</Text>
                {props.message ? (
                    <Text style={{ color: theme.muted, textAlign: "center" }}>{props.message}</Text>
                ) : null}
            </View>
        );
    },
    list: List,
    listItem: ListItem,
    swipeAction: ({ props, run, preload }) => {
        const theme = useTheme();
        return (
            <Pressable
                onPress={() => run(props.press as CommandsValue)}
                onPressIn={() => preload(props.press as CommandsValue)}
                style={{
                    backgroundColor: toneOf(theme, props.tone).fg,
                    justifyContent: "center",
                    paddingHorizontal: 20,
                }}
            >
                <Text style={{ color: "white", fontWeight: "700" }}>{props.label}</Text>
            </Pressable>
        );
    },
    button: ({ props, run, preload }) => {
        const theme = useTheme();
        const variant = (props.variant as string | undefined) ?? "secondary";
        const tone = toneOf(theme, props.tone ?? "accent");
        return (
            <Pressable
                accessibilityRole="button"
                disabled={props.disabled === true}
                onPress={() => run(props.press as CommandsValue)}
                onPressIn={() => preload(props.press as CommandsValue)}
                style={({ pressed }) => ({
                    opacity: pressed ? 0.7 : 1,
                    backgroundColor:
                        variant === "primary" ? tone.fg : variant === "plain" ? "transparent" : theme.surface,
                    borderRadius: 10,
                    paddingHorizontal: variant === "plain" ? 4 : 14,
                    paddingVertical: 8,
                })}
            >
                <Text style={{ color: variant === "primary" ? "white" : tone.fg, fontWeight: "600" }}>
                    {props.label}
                </Text>
            </Pressable>
        );
    },
    textInput: NativeTextInput,
    segmented: ({ props, set }) => {
        const theme = useTheme();
        return (
            <View
                style={{ flexDirection: "row", backgroundColor: theme.sunken, borderRadius: 9, padding: 2 }}
            >
                {(props.options as { value: string; label: string }[]).map((option) => {
                    const selected = props.bind === option.value;
                    return (
                        <Pressable
                            key={option.value}
                            accessibilityRole="button"
                            accessibilityState={{ selected }}
                            onPress={() => set("bind", option.value)}
                            style={{
                                paddingHorizontal: 10,
                                paddingVertical: 5,
                                borderRadius: 7,
                                backgroundColor: selected ? theme.surface : "transparent",
                            }}
                        >
                            <Text
                                style={{
                                    fontWeight: "600",
                                    fontSize: 13,
                                    color: selected ? theme.text : theme.muted,
                                }}
                            >
                                {option.label}
                            </Text>
                        </Pressable>
                    );
                })}
            </View>
        );
    },
    toggle: ({ props, set }) => {
        const theme = useTheme();
        return (
            <Pressable onPress={() => set("bind", props.bind !== true)}>
                <Text style={{ color: theme.text }}>
                    {props.bind === true ? "☑" : "☐"} {props.label}
                </Text>
            </Pressable>
        );
    },
    sheet: Sheet,
    actionForm: ({ props, children, locals }) => (
        <ActionFormProvider props={props}>
            <NativeForm label={props.submitLabel as string} locals={locals}>
                {children}
            </NativeForm>
        </ActionFormProvider>
    ),
    textField: TextField,
    choiceField: ChoiceField,
    option: () => null,
    hero: ({ props, render }) => {
        const theme = useTheme();
        return (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 14 }}>
                {render(props.leading as ElementsValue | undefined)}
                <View style={{ flex: 1 }}>
                    <Text style={{ fontSize: 22, fontWeight: "700", color: theme.text }}>{props.title}</Text>
                    {props.subtitle ? <Text style={{ color: theme.muted }}>{props.subtitle}</Text> : null}
                </View>
                {render(props.trailing as ElementsValue | undefined)}
            </View>
        );
    },
    island: ({ props }) => {
        const theme = useTheme();
        return (
            <View
                style={{
                    height: (props.height as number | undefined) ?? 140,
                    borderRadius: 14,
                    borderWidth: 1,
                    borderStyle: "dashed",
                    borderColor: theme.faint,
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 4,
                    padding: 12,
                }}
            >
                <Text style={{ fontWeight: "600", color: theme.text }}>{props.title}</Text>
                <Text style={{ fontFamily: "Menlo", fontSize: 11, color: theme.muted }}>
                    island · {props.src}
                </Text>
                <Text style={{ fontSize: 12, color: theme.muted, textAlign: "center" }}>
                    A sandboxed web view with its own LiveOntology port (stub).
                </Text>
            </View>
        );
    },
};
const BarScale = createContext(1);

function Stack({ props, children }: ElementProps) {
    const fill = useContext(FillContext);
    const vertical = props.direction !== "horizontal";
    return (
        <View
            style={{
                flexDirection: vertical ? "column" : "row",
                gap: (props.gap as number | undefined) ?? (vertical ? 12 : 8),
                padding: props.padding as number | undefined,
                alignItems:
                    ({ start: "flex-start", center: "center", end: "flex-end", stretch: "stretch" } as const)[
                        props.align as "start"
                    ] ?? (vertical ? "stretch" : "center"),
                justifyContent: (
                    {
                        start: "flex-start",
                        center: "center",
                        end: "flex-end",
                        between: "space-between",
                    } as const
                )[props.justify as "start"],
                flexWrap: props.wrap ? "wrap" : undefined,
                flex: fill && vertical ? 1 : undefined,
                minHeight: 0,
            }}
        >
            <FillContext.Provider value={false}>{children}</FillContext.Provider>
        </View>
    );
}

function List({ props, render }: ElementProps) {
    const theme = useTheme();
    const inScroll = useContext(InScrollContext);
    const { instance } = useScreen();
    const items = (props.items as Record<string, unknown>[] | undefined) ?? [];
    const as = props.as as string;
    const key = props.key as string;
    const query = props.query as string | undefined;
    if (!items.length && props.empty) return <>{render(props.empty as ElementsValue)}</>;
    if (inScroll)
        return (
            <View>
                {items.map((item, index) => (
                    <View key={String(item[key] ?? index)}>
                        {render(props.row as ElementsValue, { [as]: item })}
                    </View>
                ))}
            </View>
        );
    return (
        <FlatList
            style={{ flex: 1, backgroundColor: theme.surface }}
            data={items}
            keyExtractor={(item, index) => String(item[key] ?? index)}
            renderItem={({ item }) => <>{render(props.row as ElementsValue, { [as]: item })}</>}
            {...(props.rowHeight
                ? {
                      getItemLayout: (_: unknown, index: number) => ({
                          length: props.rowHeight as number,
                          offset: (props.rowHeight as number) * index,
                          index,
                      }),
                  }
                : {})}
            onEndReachedThreshold={0.5}
            onEndReached={() => {
                const limit = query
                    ? instance.queries().find((q) => q.name === query)?.query.page?.limit
                    : undefined;
                if (query && limit !== undefined && items.length >= limit)
                    instance.loadMore(query, (props.pageSize as number | undefined) ?? 50);
            }}
            ListHeaderComponent={props.header ? <>{render(props.header as ElementsValue)}</> : null}
        />
    );
}

function ListItem({ props, render, run, preload }: ElementProps) {
    const theme = useTheme();
    const press = props.press as CommandsValue | undefined;
    const leading = props.swipeLeading as ElementsValue | undefined;
    const trailing = props.swipeTrailing as ElementsValue | undefined;
    const swipeable = useRef<{ close(): void } | null>(null);
    const row = (
        <Pressable
            disabled={!press}
            onPress={() => run(press)}
            onPressIn={() => preload(press)}
            style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 12,
                paddingHorizontal: 16,
                minHeight: 60,
                paddingVertical: 8,
                backgroundColor: pressed ? theme.sunken : theme.surface,
                borderBottomWidth: StyleSheet.hairlineWidth,
                borderBottomColor: theme.border,
            })}
        >
            {render(props.leading as ElementsValue | undefined)}
            <View style={{ flex: 1, minWidth: 0 }}>
                <Text numberOfLines={1} style={{ fontSize: 15, fontWeight: "500", color: theme.text }}>
                    {props.title}
                </Text>
                {props.subtitle ? (
                    <Text numberOfLines={1} style={{ fontSize: 13, color: theme.muted }}>
                        {props.subtitle}
                    </Text>
                ) : null}
            </View>
            <View style={{ flexDirection: "row", gap: 6, alignItems: "center" }}>
                {render(props.trailing as ElementsValue | undefined)}
            </View>
        </Pressable>
    );
    if (!leading && !trailing) return row;
    // Actions close the row before they run.
    const actions = (slot: ElementsValue | undefined) =>
        slot ? (
            <View
                style={{ flexDirection: "row" }}
                onTouchEnd={() => setTimeout(() => swipeable.current?.close(), 0)}
            >
                {render(slot)}
            </View>
        ) : undefined;
    return (
        <Swipeable
            ref={swipeable as never}
            friction={1.5}
            {...(leading ? { renderLeftActions: () => actions(leading) } : {})}
            {...(trailing ? { renderRightActions: () => actions(trailing) } : {})}
        >
            {row}
        </Swipeable>
    );
}

/** The host owns the text while it is edited; the bound state changes as typing pauses. */
function NativeTextInput({ props, set }: ElementProps) {
    const theme = useTheme();
    const [text, setText] = useState(String(props.bind ?? ""));
    const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    useEffect(() => () => clearTimeout(timer.current), []);
    return (
        <TextInput
            value={text}
            placeholder={props.placeholder as string | undefined}
            placeholderTextColor={theme.faint}
            clearButtonMode="while-editing"
            returnKeyType="search"
            onChangeText={(value) => {
                setText(value);
                if (props.commit === "submit") return;
                clearTimeout(timer.current);
                timer.current = setTimeout(() => set("bind", value), 250);
            }}
            onSubmitEditing={() => set("bind", text)}
            style={{
                flexGrow: 1,
                minWidth: 160,
                backgroundColor: theme.sunken,
                borderRadius: 10,
                paddingHorizontal: 12,
                paddingVertical: 8,
                color: theme.text,
            }}
        />
    );
}

function Sheet({ id, props, children }: ElementProps) {
    const theme = useTheme();
    const { snapshot, instance } = useScreen();
    return (
        <Modal
            visible={snapshot.sheet === id}
            animationType="slide"
            presentationStyle="pageSheet"
            onRequestClose={() => instance.closeSheet()}
        >
            <ThemeContext.Provider value={theme}>
                <View style={{ flex: 1, backgroundColor: theme.bg }}>
                    <View
                        style={{
                            flexDirection: "row",
                            justifyContent: "space-between",
                            alignItems: "center",
                            padding: 16,
                        }}
                    >
                        <Text style={{ fontSize: 17, fontWeight: "700", color: theme.text }}>
                            {props.title}
                        </Text>
                        <Pressable onPress={() => instance.closeSheet()} hitSlop={10}>
                            <Text style={{ color: theme.tones.accent!.fg, fontWeight: "600" }}>Cancel</Text>
                        </Pressable>
                    </View>
                    <ScrollView
                        contentContainerStyle={{ padding: 16, gap: 16 }}
                        keyboardShouldPersistTaps="handled"
                    >
                        {children}
                    </ScrollView>
                </View>
            </ThemeContext.Provider>
        </Modal>
    );
}

function NativeForm({
    label,
    locals,
    children,
}: {
    readonly label: string;
    readonly locals: Readonly<Record<string, unknown>>;
    readonly children: ReactNode;
}) {
    const theme = useTheme();
    const submit = useFormSubmit(locals);
    return (
        <View style={{ gap: 14 }}>
            {children}
            <Pressable
                accessibilityRole="button"
                onPress={() => void submit()}
                style={({ pressed }) => ({
                    alignSelf: "flex-start",
                    backgroundColor: theme.tones.accent!.fg,
                    opacity: pressed ? 0.7 : 1,
                    borderRadius: 10,
                    paddingHorizontal: 16,
                    paddingVertical: 10,
                })}
            >
                <Text style={{ color: "white", fontWeight: "700" }}>{label}</Text>
            </Pressable>
        </View>
    );
}

function TextField({ props }: ElementProps) {
    const theme = useTheme();
    const parameter = props.parameter as string;
    useSeedFormField(parameter, props.initial);
    const [value, setValue] = useFormField(parameter, props.initial);
    return (
        <View style={{ gap: 6 }}>
            <Text style={{ color: theme.muted, fontSize: 13, fontWeight: "600" }}>{props.label}</Text>
            <TextInput
                accessibilityLabel={props.label as string}
                value={String(value ?? "")}
                placeholder={props.placeholder as string | undefined}
                placeholderTextColor={theme.faint}
                multiline={props.multiline === true}
                onChangeText={setValue}
                style={{
                    backgroundColor: theme.surface,
                    borderRadius: 10,
                    padding: 12,
                    minHeight: props.multiline ? 80 : undefined,
                    color: theme.text,
                }}
            />
        </View>
    );
}

function ChoiceField({ props, resolveSlot }: ElementProps) {
    const theme = useTheme();
    const parameter = props.parameter as string;
    useSeedFormField(parameter, props.initial);
    const [value, setValue] = useFormField(parameter, props.initial);
    const options = choiceOptions(props, resolveSlot);
    return (
        <View style={{ gap: 6 }}>
            <Text style={{ color: theme.muted, fontSize: 13, fontWeight: "600" }}>{props.label}</Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6 }}>
                {options.map((option, index) => {
                    const selected = option.value === value;
                    return (
                        <Pressable
                            key={index}
                            onPress={() => setValue(selected ? undefined : option.value)}
                            style={{
                                paddingHorizontal: 12,
                                paddingVertical: 7,
                                borderRadius: 999,
                                backgroundColor: selected ? theme.tones.accent!.fg : theme.surface,
                            }}
                        >
                            <Text style={{ color: selected ? "white" : theme.text, fontWeight: "500" }}>
                                {option.label}
                            </Text>
                        </Pressable>
                    );
                })}
            </ScrollView>
        </View>
    );
}

export const nativeCatalog: Catalog = {
    name: "react-native",
    compatibilityDate: "2026-12-01",
    components,
    Shell,
    ScreenFrame,
    Unknown: ({ type }) => (
        <Text style={{ color: "#cc3340", fontSize: 12 }}>Unsupported element: {type}</Text>
    ),
    Loading: () => <ActivityIndicator style={{ padding: 40 }} />,
    ErrorView: ({ error }) => (
        <View style={{ padding: 40, alignItems: "center", gap: 6 }}>
            <Text style={{ fontWeight: "600" }}>
                {error.kind === "NotFound" ? "Not found" : "Couldn't load this"}
            </Text>
            <Text style={{ color: "#6b6b76", textAlign: "center" }}>{error.message}</Text>
        </View>
    ),
    // Native transitions animate layout; shared-element transitions keyed by identity need
    // Reanimated's shared transitions, which this prototype leaves out.
    transition: (update) => {
        LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
        update();
    },
    confirm: (message) =>
        new Promise((resolve) =>
            Alert.alert(message, undefined, [
                { text: "Cancel", style: "cancel", onPress: () => resolve(false) },
                { text: "OK", onPress: () => resolve(true) },
            ])
        ),
};
