import React, { useState } from "react";
import { Button, Card, Heading, Text, VStack } from "@chakra-ui/react";
import { DateTime } from "luxon";
import { retryUpdate, waitingUpdate } from "../engine/starter_link.js";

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
    const daily = "It is tried again once a day, or now with the button.";
    if (failure.reason === "needs-vau-place") {
        return [waits, `It needs vau.place once, to read back older data this browser keeps there, and vau.place could not be reached during its last try (${when}). It is tried again each time Volodyslav opens.`];
    }
    if (failure.reason === "skipped") return [waits, `It was skipped for now when it was last tried (${when}). ${daily}`];
    if (failure.reason === "interrupted") {
        return [waits, `Its last try (${when}) stopped before it finished, as the tab closed or the browser stopped. ${daily}`];
    }
    if (failure.reason === "storage-full") {
        return [waits, `This browser's storage was full during its last try (${when}), so it could not update this browser's data; nothing was changed. Free some space on this device. ${daily}`];
    }
    const why = failure.reason === "incompatible" ? "It could not update this browser's data" : "The update failed";
    const detail = failure.detail === "" ? "" : `: ${failure.detail}`;
    return [waits, `${why} when it was last tried (${when})${detail}. ${daily}`];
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
