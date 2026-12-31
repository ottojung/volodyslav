import React, { useState } from "react";
import { Button, Card, Heading, Text, VStack } from "@chakra-ui/react";
import { DateTime } from "luxon";
import { refusedUpdate, retryUpdate, waitingUpdate } from "../engine/starter_link.js";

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

/**
 * What Settings says of a newer release this browser can't take by itself, as its name
 * is not ordered after the version the data is at (`starter/choose.js`, `isOlder`):
 * that it is out, what that means for synchronizing, and how to use it here without
 * losing an entry. Devices at different versions don't sync, so entries saved here
 * after the other devices moved to the new release reach them in no other way: the
 * user checks that the newest of them is on such a device before clearing anything.
 * @param {{ version: string, live: string }} refused
 * @returns {Array<string>}
 */
export function refusedWords(refused) {
    const { version, live } = refused;
    return [
        `Volodyslav ${version} is out, but this browser can't take it as an update by itself: its name doesn't show that it comes after ${live}, the version this browser's diary is at. This browser keeps working at ${live}, but devices sync only when they run the same version, so it doesn't sync with devices that run ${version}: entries saved here since your other devices moved to ${version} don't reach them, and theirs don't reach this browser.`,
        `To use ${version} here, this site's data in this browser has to be cleared, and that deletes every entry saved here that no device at ${version} has. So first, on a device that runs ${version}, look for the newest entry you saved in this browser. If it is not there, don't clear anything: keep using this browser as it is, and copy the entries missing there by hand first. Once the newest entry saved here is on a device at ${version}: on an owner device, open the Devices page and under “Add a device” make an invitation link for this browser; then clear this site's data in this browser and open that link here.`,
    ];
}

/** The update card of Settings; shown only while an update waits, or one can't be taken. */
export function UpdateCard() {
    const [update] = useState(() => waitingUpdate());
    const [refused] = useState(() => refusedUpdate());
    const [starting, setStarting] = useState(false);
    if (update === undefined && refused !== undefined) {
        return (
            <Card.Root shadow="md" borderRadius="xl">
                <Card.Body>
                    <VStack gap={3} align="stretch">
                        <Heading size="sm">A newer release can't be taken here</Heading>
                        {refusedWords(refused).map((text) => <Text key={text} fontSize="sm">{text}</Text>)}
                    </VStack>
                </Card.Body>
            </Card.Root>
        );
    }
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
