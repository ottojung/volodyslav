import React, { useCallback, useEffect, useState } from "react";
import { Box, Button, Card, Field, Heading, HStack, Input, Spinner, Text, VStack } from "@chakra-ui/react";
import { DateTime } from "luxon";
import { useToast } from "../toast.jsx";
import { isBrowserBuild } from "../engine/device_keys.js";
import { KeepDataNotice } from "../KeepDataNotice.jsx";
import { fetchMemory, fetchStorage, mendDamagedRows, saveMemoryCap, saveStorageLimit } from "./storage_api.js";
import {
    ALL_SENT_TEXT, LOST_TEXT, MEMORY_TEXT, RESET_STEPS, RESET_WARNING, UNCOMPRESSED_TEXT, UNSENT_UNKNOWN_TEXT,
    damagedRowsText, lastPassText, lostCountText, megabytesOf, mendResultText, needsResetText, overReasonText, parseMegabytes,
    sizeText, sizeTextAtStart, unsentLostText,
} from "./storage_words.js";

/** @typedef {import('./storage_api.js').StorageReport} StorageReport */
/** @typedef {import('./storage_api.js').MemorySetting} MemorySetting */

/** @returns {StorageReport | undefined} */
function noReport() {
    return undefined;
}

/** @returns {MemorySetting | undefined} */
function noMemory() {
    return undefined;
}

/**
 * A highlighted note, for warnings.
 * @param {{ children: React.ReactNode, label: string }} props
 * @returns {React.JSX.Element}
 */
function Warning({ children, label }) {
    return (
        <Box role="alert" aria-label={label} borderWidth="1px" borderColor="orange.300" bg="orange.50" color="orange.900" p={3} borderRadius="md">
            <VStack gap={1} align="stretch">{children}</VStack>
        </Box>
    );
}

/**
 * Whether what this browser saved is safe on vau.place: said only when everything was
 * counted and nothing is unsent.
 * @param {StorageReport['counted']} counted
 * @returns {string}
 */
function safetyText(counted) {
    if (counted === undefined || !counted.unsentKnown) return UNSENT_UNKNOWN_TEXT;
    return counted.unsentBytes > 0 ? unsentLostText(counted.unsentBytes) : ALL_SENT_TEXT;
}

/**
 * What Volodyslav counts and what the browser reports.
 * @param {{ report: StorageReport }} props
 * @returns {React.JSX.Element}
 */
function Counts({ report }) {
    const counted = report.counted;
    const browser = report.browser;
    return (
        <VStack gap={1} align="stretch" fontSize="sm">
            {counted === undefined ? (
                <Text>Nothing is stored yet.</Text>
            ) : (
                <>
                    <Text>
                        Volodyslav stores {sizeText(counted.storedBytes)}: {sizeText(counted.databaseBytes)} of data
                        and {sizeText(counted.fileBytes)} of photos, recordings and other files.
                    </Text>
                    <Text>Of this, {sizeText(counted.floorBytes)} must stay on this device whatever the limit.</Text>
                    <Text>{sizeTextAtStart(counted.droppableBytes)} can be moved to vau.place now.</Text>
                    {counted.unsentBytes > 0 && <Text>{sizeTextAtStart(counted.unsentBytes)} is not on vau.place yet.</Text>}
                    {!counted.unsentKnown && <Text>{UNSENT_UNKNOWN_TEXT}</Text>}
                </>
            )}
            {browser?.usage !== undefined && (
                <Text color="gray.500">
                    The browser counts {sizeText(browser.usage)} for this site
                    {browser.quota === undefined ? "" : ", of " + sizeText(browser.quota) + " it allows"}. It counts its own
                    overhead too, so it differs from Volodyslav&apos;s number. {UNCOMPRESSED_TEXT}
                </Text>
            )}
        </VStack>
    );
}

/**
 * How to load everything again into this browser, after `intro`.
 * @param {{ intro: string }} props
 * @returns {React.JSX.Element}
 */
function ResetSteps({ intro }) {
    return (
        <>
            <Text fontSize="sm">{intro}</Text>
            <ol style={{ fontSize: "0.875rem", paddingLeft: "1.25rem" }}>
                {RESET_STEPS.map((step) => <li key={step}>{step}</li>)}
            </ol>
            <Text fontSize="sm">{RESET_WARNING}</Text>
        </>
    );
}

/**
 * The warning for damaged values rows, with the button that mends them.
 * @param {{ damaged: StorageReport['damagedRows'], onMended: () => Promise<void> }} props
 * @returns {React.JSX.Element}
 */
function DamagedWarning({ damaged, onMended }) {
    const toast = useToast();
    const [busy, setBusy] = useState(false);
    const [needsReset, setNeedsReset] = useState(0);
    const mend = async () => {
        setBusy(true);
        try {
            const result = await mendDamagedRows();
            setNeedsReset(result.needsReset);
            toast({ title: mendResultText(result), status: result.left === 0 ? "success" : "warning", duration: 5000, isClosable: true });
            await onMended();
        } catch (error) {
            toast({ title: "Could not mend: " + (error instanceof Error ? error.message : String(error)), status: "error", duration: 5000, isClosable: true });
        } finally {
            setBusy(false);
        }
    };
    return (
        <Warning label="Damaged data">
            <Text fontSize="sm">{damagedRowsText(damaged.count, damaged.deletesStopped)}</Text>
            <HStack><Button size="sm" onClick={mend} loading={busy}>Mend</Button></HStack>
            {needsReset > 0 && <ResetSteps intro={needsResetText(needsReset)} />}
        </Warning>
    );
}

/**
 * The memory setting.
 * @param {{ memory: MemorySetting, onSaved: (memory: MemorySetting) => void }} props
 * @returns {React.JSX.Element}
 */
function MemoryField({ memory, onSaved }) {
    const toast = useToast();
    const [text, setText] = useState(megabytesOf(memory.capBytes));
    const [problem, setProblem] = useState("");
    const save = async () => {
        const capBytes = parseMegabytes(text);
        if (capBytes === undefined || capBytes < memory.minimumBytes) {
            setProblem("Enter a whole number of MB, at least " + megabytesOf(memory.minimumBytes) + ".");
            return;
        }
        setProblem("");
        try {
            onSaved(await saveMemoryCap(capBytes));
            toast({ title: "Memory setting saved", status: "success", duration: 3000, isClosable: true });
        } catch (error) {
            setProblem(error instanceof Error ? error.message : String(error));
        }
    };
    return (
        <VStack gap={2} align="stretch">
            <Heading size="xs">Memory</Heading>
            <Text fontSize="sm">{MEMORY_TEXT}</Text>
            <Field.Root invalid={problem !== ""}>
                <label htmlFor="memory-cap" style={{ fontSize: "0.875rem" }}>Memory cap (MB)</label>
                <HStack>
                    <Input id="memory-cap" inputMode="numeric" value={text} onChange={(e) => setText(e.target.value)} maxW="10rem" />
                    <Button size="sm" onClick={save}>Save memory cap</Button>
                </HStack>
                {problem !== "" && <Text fontSize="sm" color="red.500">{problem}</Text>}
            </Field.Root>
            <Text fontSize="sm" color="gray.500">
                {memory.keepsSummary
                    ? "At this setting Volodyslav keeps a summary of your data in memory between saves, so saving is faster."
                    : "At this setting Volodyslav keeps no summary of your data in memory between saves, so each save reads it again."}
            </Text>
        </VStack>
    );
}

/**
 * Settings' storage section, in the browser build only
 * (`docs/specs/skrynia-local-storage-limit.md`, "Settings").
 * @returns {React.JSX.Element | null}
 */
export function StorageCard() {
    const toast = useToast();
    const [report, setReport] = useState(noReport());
    const [memory, setMemory] = useState(noMemory());
    const [failure, setFailure] = useState("");
    const [limitText, setLimitText] = useState("");
    const [limitProblem, setLimitProblem] = useState("");
    const browser = isBrowserBuild();

    const load = useCallback(async () => {
        try {
            const next = await fetchStorage();
            setReport(next);
            setLimitText(megabytesOf(next.limitBytes));
            setMemory(await fetchMemory());
            setFailure("");
        } catch (error) {
            setFailure(error instanceof Error ? error.message : String(error));
        }
    }, []);

    useEffect(() => { if (browser) void load(); }, [browser, load]);
    if (!browser) return null;

    const saveLimit = async () => {
        const limitBytes = parseMegabytes(limitText);
        const minimum = report?.minimumLimitBytes;
        if (limitBytes === undefined) {
            setLimitProblem("Enter a whole number of MB.");
            return;
        }
        if (minimum !== undefined && limitBytes < minimum) {
            setLimitProblem("The limit must be at least " + megabytesOf(minimum) + " MB.");
            return;
        }
        setLimitProblem("");
        try {
            await saveStorageLimit(limitBytes);
            toast({ title: "Storage limit saved", status: "success", duration: 3000, isClosable: true });
            await load();
        } catch (error) {
            setLimitProblem(error instanceof Error ? error.message : String(error));
        }
    };

    return (
        <Card.Root shadow="md" borderRadius="xl">
            <Card.Body>
                <VStack gap={4} align="stretch">
                    <Heading size="sm">Storage on this device</Heading>
                    <Text fontSize="sm" color="gray.500">
                        Volodyslav keeps what it stores in this browser under this limit by moving older data to
                        vau.place, and fetches it back when it is needed.
                    </Text>
                    <KeepDataNotice unsentText={report === undefined ? undefined : safetyText(report.counted)} />
                    {failure !== "" && <Text color="red.600" fontSize="sm">Could not read the storage: {failure}</Text>}
                    {report === undefined && failure === "" && <HStack><Spinner size="sm" /><Text fontSize="sm">Counting…</Text></HStack>}
                    {report !== undefined && (
                        <>
                            <Field.Root invalid={limitProblem !== ""}>
                                <label htmlFor="storage-limit" style={{ fontSize: "0.875rem" }}>Storage limit (MB)</label>
                                <HStack>
                                    <Input id="storage-limit" inputMode="numeric" value={limitText} onChange={(e) => setLimitText(e.target.value)} maxW="10rem" />
                                    <Button size="sm" onClick={saveLimit}>Save limit</Button>
                                </HStack>
                                {report.minimumLimitBytes !== undefined && (
                                    <Text fontSize="sm" color="gray.500">
                                        At least {megabytesOf(report.minimumLimitBytes)} MB: what must stay on this device, with room to grow.
                                    </Text>
                                )}
                                {limitProblem !== "" && <Text fontSize="sm" color="red.500">{limitProblem}</Text>}
                            </Field.Root>
                            <Counts report={report} />
                            {report.over.length > 0 && report.counted !== undefined && (
                                <Warning label="Over the limit">
                                    <Text fontWeight="semibold" fontSize="sm">
                                        Volodyslav stores {sizeText(report.counted.storedBytes - report.limitBytes)} more than the limit.
                                    </Text>
                                    {report.over.map((reason) => <Text key={reason} fontSize="sm">{overReasonText(reason, report.minimumLimitBytes)}</Text>)}
                                </Warning>
                            )}
                            {report.damagedRows.count > 0 && <DamagedWarning damaged={report.damagedRows} onMended={load} />}
                            {report.lostItems > 0 && (
                                <Warning label="Lost items">
                                    <Text fontWeight="semibold" fontSize="sm">{lostCountText(report.lostItems)}</Text>
                                    <Text fontSize="sm">{LOST_TEXT}</Text>
                                    <Text fontSize="sm">{safetyText(report.counted)}</Text>
                                    <ResetSteps intro="To load it all again into this browser:" />
                                </Warning>
                            )}
                            <Text fontSize="sm">{lastPassText(report.lastPass, DateTime.now().toMillis())}</Text>
                        </>
                    )}
                    {memory !== undefined && <MemoryField memory={memory} onSaved={setMemory} />}
                </VStack>
            </Card.Body>
        </Card.Root>
    );
}
