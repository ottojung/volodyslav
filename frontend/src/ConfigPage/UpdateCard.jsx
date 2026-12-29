import React, { useState } from "react";
import { Button, Card, Heading, Text, VStack } from "@chakra-ui/react";
import { DateTime } from "luxon";
import { retryUpdate, waitingUpdate } from "../engine/starter_link.js";
import { MAX_INTERRUPTED } from "../starter/choose.js";

/**
 * What Settings says of an update that waits in the browser build
 * (`docs/specs/skrynia-browser-runtime.md`, "Installing and updating the app"): that it
 * waits, why its last try did not start it, and when it is tried again.
 * @param {import('../engine/starter_link.js').WaitingUpdate} update
 * @returns {Array<string>}
 */
export function updateWords(update) {
    const waits = `Volodyslav ${update.version} is downloaded and waits. Until it starts, this version keeps running and saves entries as usual.`;
    const failure = update.failure;
    if (failure === undefined) return [waits, "It starts the next time Volodyslav opens."];
    const when = DateTime.fromMillis(failure.atMillis).toLocaleString(DateTime.DATETIME_MED);
    if (failure.reason === "needs-vau-place" && !failure.midway) {
        return [waits, `It needs vau.place once, to read back older data this browser keeps there, and vau.place could not be reached when it was last tried (${when}). It is tried again each time Volodyslav opens.`];
    }
    if (failure.reason === "needs-vau-place") {
        return [waits, `It needs vau.place once, to read back older data this browser keeps there, and vau.place stopped answering during its last try (${when}). It is tried again when Volodyslav opens an hour after that, or now with the button.`];
    }
    if (failure.reason === "interrupted" && failure.tries < MAX_INTERRUPTED) {
        return [waits, `Its last try (${when}) stopped before it finished, as the tab closed or the browser stopped. It is tried again the next time Volodyslav opens.`];
    }
    if (failure.reason === "interrupted") {
        return [waits, `Its last ${String(failure.tries)} tries stopped before they finished, the last at ${when}, as the tab closed or the browser stopped. It is tried again once a day, or now with the button.`];
    }
    const why = failure.reason === "incompatible" ? "It could not update this browser's data" : "The update failed";
    const detail = failure.detail === "" ? "" : `: ${failure.detail}`;
    return [waits, `${why} when it was last tried (${when})${detail}. It is tried again once a day, or now with the button.`];
}

/** The update card of Settings; shown only while an update waits. */
export function UpdateCard() {
    const [update] = useState(() => waitingUpdate());
    const [starting, setStarting] = useState(false);
    if (update === undefined) return null;
    const tryAgain = () => {
        setStarting(true);
        retryUpdate().catch(() => setStarting(false));
    };
    return (
        <Card.Root shadow="md" borderRadius="xl">
            <Card.Body>
                <VStack gap={3} align="stretch">
                    <Heading size="sm">An update waits</Heading>
                    {updateWords(update).map((text) => <Text key={text} fontSize="sm">{text}</Text>)}
                    <Button size="sm" onClick={tryAgain} loading={starting} loadingText="Starting…">Try the update again</Button>
                </VStack>
            </Card.Body>
        </Card.Root>
    );
}
