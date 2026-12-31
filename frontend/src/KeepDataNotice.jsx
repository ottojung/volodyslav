import React, { useEffect, useState } from "react";
import { Box, Button, HStack, Text, VStack } from "@chakra-ui/react";
import { askToKeep, engineOf, readKeepState } from "./engine/keep_data.js";
import { KEEP_BUTTON, KEPT_TEXT, REFUSED_TEXT, UNKNOWN_TEXT, helpWords, riskWords } from "./engine/keep_words.js";

/** @typedef {import('./engine/keep_data.js').KeepState} KeepState */

/** @returns {KeepState | undefined} */
function notRead() {
    return undefined;
}

/**
 * Whether this browser may delete what Volodyslav keeps here, what that would cost and
 * what helps, with the button that asks it not to (`engine/keep_data.js`). In Settings
 * it also says when the data is kept; with `onDismiss`, as shown right after joining,
 * it shows only while the data is not kept, with "Not now".
 * @param {{ unsentText?: string, onDismiss?: () => void }} props - `unsentText` says what is not on vau.place yet.
 * @returns {React.JSX.Element | null}
 */
export function KeepDataNotice({ unsentText, onDismiss }) {
    const [state, setState] = useState(notRead());
    const [asked, setAsked] = useState(false);
    const [busy, setBusy] = useState(false);
    useEffect(() => {
        let live = true;
        void readKeepState().then((read) => { if (live) setState(read); });
        return () => { live = false; };
    }, []);
    if (state === undefined) return null;
    if (state.persisted !== false) {
        if (onDismiss !== undefined) return null;
        return <Text fontSize="sm">{state.persisted === true ? KEPT_TEXT : UNKNOWN_TEXT}</Text>;
    }
    const engine = engineOf(globalThis.navigator?.userAgent ?? "");
    const ask = async () => {
        setBusy(true);
        await askToKeep();
        setState(await readKeepState());
        setAsked(true);
        setBusy(false);
    };
    return (
        <Box role="alert" aria-label="Keeping the diary on this device" borderWidth="1px" borderColor="orange.300" bg="orange.50" color="orange.900" p={3} borderRadius="md">
            <VStack gap={2} align="stretch">
                {riskWords(engine).map((text) => <Text key={text} fontSize="sm">{text}</Text>)}
                {unsentText !== undefined && <Text fontSize="sm">{unsentText}</Text>}
                {helpWords(engine, state, asked).map((text) => <Text key={text} fontSize="sm">{text}</Text>)}
                {asked && <Text fontSize="sm" fontWeight="semibold">{REFUSED_TEXT}</Text>}
                <HStack>
                    <Button size="sm" onClick={() => { void ask(); }} loading={busy}>{KEEP_BUTTON}</Button>
                    {onDismiss !== undefined && <Button size="sm" variant="ghost" onClick={onDismiss}>Not now</Button>}
                </HStack>
            </VStack>
        </Box>
    );
}
