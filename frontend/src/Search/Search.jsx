import React, { useState, useRef, useEffect } from "react";
import { useNavigationType } from "react-router-dom";
import { Container, VStack, Card, Input, Text, Box, Spinner, Button } from "@chakra-ui/react";
import { searchEntries, searchDeletedEntries, fetchAdditionalProperties, restoreEntryById, reloadDeletedPages } from "./api.js";
import { logger } from "../DescriptionEntry/logger.js";
import SearchResultRow from "./SearchResultRow.jsx";
import { useOnlineRetry } from "../online_retry.js";
import {
    SPACING,
    SIZES,
    CARD_STYLES,
    TEXT_STYLES,
    INPUT_STYLES,
} from "../DescriptionEntry/styles.js";

const SEARCH_STATE_KEY = "volodyslav_search_state";

const COPY_STATUS_IDLE = 'idle';
const COPY_STATUS_SUCCESS = 'success';
const COPY_STATUS_ERROR = 'error';

/**
 * @typedef {import('../DescriptionEntry/entry.js').Entry} Entry
 */

/** @type {Entry[]} */
const EMPTY_ENTRIES = [];
/** @type {string|null} */
const NO_ERROR = null;
/** @type {string|null} */
const NOT_RESTORING = null;

/**
 * Saves the current search state to sessionStorage so it can be restored
 * when the user navigates back.
 * @param {string} pattern
 * @param {Entry[]} results
 * @param {number} page
 * @param {boolean} hasMore
 * @param {string|null} error
 * @param {boolean} showDeleted
 */
function saveSearchState(pattern, results, page, hasMore, error, showDeleted) {
    try {
        sessionStorage.setItem(
            SEARCH_STATE_KEY,
            JSON.stringify({ pattern, results, page, hasMore, error, showDeleted })
        );
    } catch {
        // sessionStorage might be unavailable in some environments
    }
}

/**
 * Loads previously saved search state from sessionStorage.
 * @returns {{ pattern: string, results: Entry[], page: number, hasMore: boolean, error: string|null, showDeleted?: boolean } | null}
 */
function loadSearchState() {
    try {
        const saved = sessionStorage.getItem(SEARCH_STATE_KEY);
        if (saved) {
            return JSON.parse(saved);
        }
    } catch {
        // ignore parse errors
    }
    return null;
}

/**
 * Search page component.
 * Shows a regex search field at the top and matching entries below.
 * Clicking an entry navigates to its detail page. A toggle switches to the
 * deleted entries, where each entry has a Restore button instead.
 * @returns {React.JSX.Element}
 */
export default function Search() {
    const navigationType = useNavigationType();

    // The lazy useState initializer captures navigationType from the current render's scope
    // and runs only once on mount, giving us the correct "back navigation" state.
    const [restoredState] = useState(() => navigationType === "POP" ? loadSearchState() : null);

    const [pattern, setPattern] = useState(restoredState?.pattern ?? "");
    const [results, setResults] = useState(restoredState?.results ?? EMPTY_ENTRIES);
    const [isLoading, setIsLoading] = useState(restoredState === null);
    const [isLoadingMore, setIsLoadingMore] = useState(false);
    const [error, setError] = useState(restoredState?.error ?? NO_ERROR);
    const [page, setPage] = useState(restoredState?.page ?? 1);
    const [hasMore, setHasMore] = useState(restoredState?.hasMore ?? false);
    const [showDeleted, setShowDeleted] = useState(restoredState?.showDeleted ?? false);
    const [waitsForVauPlace, setWaitsForVauPlace] = useState(false);
    const onlineAttempt = useOnlineRetry(waitsForVauPlace);
    const [restoringId, setRestoringId] = useState(NOT_RESTORING);
    const [restoreError, setRestoreError] = useState(NO_ERROR);
    const [isCopying, setIsCopying] = useState(false);
    const [copyStatus, setCopyStatus] = useState(COPY_STATUS_IDLE);
    const inputRef = useRef(null);
    const searchSequenceRef = useRef(0);
    const copySequenceRef = useRef(0);
    // Tracks whether the initial fetch should be skipped because state was restored.
    const isStateRestoredRef = useRef(restoredState !== null);

    useEffect(() => {
        if (restoredState !== null) {
            return;
        }
        if (inputRef.current) {
            // @ts-expect-error: inputRef is not typed, but focus() is valid for Chakra Input
            inputRef.current.focus();
        }
    }, [restoredState]);

    useEffect(() => {
        setError(null);
        setRestoreError(NO_ERROR);
        setCopyStatus(COPY_STATUS_IDLE);
        setIsCopying(false);
        ++copySequenceRef.current;

        if (isStateRestoredRef.current) {
            isStateRestoredRef.current = false;
            return;
        }

        setIsLoading(true);
        const sequence = ++searchSequenceRef.current;

        const timer = setTimeout(async () => {
            const { results: found, hasMore: more, error: err, needsVauPlace } = await (showDeleted ? searchDeletedEntries : searchEntries)(pattern, 1);
            if (sequence !== searchSequenceRef.current) return;
            setResults(found);
            setPage(1);
            setHasMore(more);
            setError(err !== undefined ? err : null);
            setWaitsForVauPlace(needsVauPlace === true);
            setIsLoading(false);
        }, 300);

        return () => clearTimeout(timer);
    }, [pattern, showDeleted, onlineAttempt]);

    /**
     * Saves current search state before navigating to an entry so the state
     * can be restored when the user presses the browser back button.
     */
    function handleEntryLinkClick() {
        saveSearchState(pattern, results, page, hasMore, error, showDeleted);
    }

    async function handleLoadMore() {
        const nextPage = page + 1;
        const sequence = searchSequenceRef.current;
        setIsLoadingMore(true);
        const { results: found, hasMore: more, error: err } = await (showDeleted ? searchDeletedEntries : searchEntries)(pattern, nextPage);
        if (sequence !== searchSequenceRef.current) {
            // The pattern or the list changed while this page was loading.
            setIsLoadingMore(false);
            return;
        }
        if (err === undefined) {
            setResults(prev => [...prev, ...found]);
            setPage(nextPage);
            setHasMore(more);
        } else {
            setError(err);
        }
        setIsLoadingMore(false);
    }

    /**
     * Restores a deleted entry and takes it off the deleted list.
     *
     * The deleted list is then fetched again up to the pages already shown,
     * so that the next "Load more" starts at the right entry. A failed
     * restore is reported even when a new search has started meanwhile.
     * @param {string} id
     */
    async function handleRestore(id) {
        const sequence = searchSequenceRef.current;
        setRestoringId(id);
        setRestoreError(NO_ERROR);
        const restored = await restoreEntryById(id);
        if (!restored) {
            setRestoreError("Failed to restore entry");
            setRestoringId(NOT_RESTORING);
            return;
        }
        if (sequence !== searchSequenceRef.current) {
            // A new search started; it lists the deleted entries afresh.
            setRestoringId(NOT_RESTORING);
            return;
        }
        setResults(prev => prev.filter((entry) => entry.id !== id));
        const reloaded = await reloadDeletedPages(pattern, page);
        if (sequence === searchSequenceRef.current) {
            if (reloaded.error === undefined) {
                setResults(reloaded.results);
                setHasMore(reloaded.hasMore);
            } else {
                setError(reloaded.error);
            }
        }
        setRestoringId(NOT_RESTORING);
    }

    async function handleCopy() {
        const copySequence = ++copySequenceRef.current;
        setIsCopying(true);
        setCopyStatus(COPY_STATUS_IDLE);
        try {
            const items = await Promise.all(
                results.map(async (entry) => {
                    const props = await fetchAdditionalProperties(entry.id, "basic_context");
                    return {
                        input: entry.input,
                        date: entry.date,
                        basicContext: (props.basic_context ?? []).map((item) => ({
                            input: item.input,
                            date: item.date,
                        })),
                    };
                })
            );
            if (copySequence !== copySequenceRef.current) return;
            await navigator.clipboard.writeText(JSON.stringify(items, null, 2));
            if (copySequence !== copySequenceRef.current) return;
            setCopyStatus(COPY_STATUS_SUCCESS);
        } catch (err) {
            logger.error("Failed to copy entries to clipboard:", err);
            if (copySequence !== copySequenceRef.current) return;
            setCopyStatus(COPY_STATUS_ERROR);
        }
        if (copySequence !== copySequenceRef.current) return;
        setIsCopying(false);
    }

    return (
        <Container maxW={SIZES.containerMaxW} px={4} py={SPACING.xxl}>
            <VStack gap={SPACING.xxl} align="stretch" justify="flex-start" minH="70vh">
                <Card.Root {...CARD_STYLES.main}>
                    <Card.Body p={SPACING.xl}>
                        <VStack gap={SPACING.sm} align="stretch">
                            <Input
                                placeholder={showDeleted ? "Search deleted entries by regex..." : "Search entries by regex..."}
                                value={pattern}
                                onChange={(e) => setPattern(e.target.value)}
                                ref={inputRef}
                                {...INPUT_STYLES}
                            />
                            <Box textAlign="right">
                                <Button
                                    size="sm"
                                    variant="ghost"
                                    colorPalette={showDeleted ? "blue" : "gray"}
                                    aria-pressed={showDeleted}
                                    disabled={restoringId !== null}
                                    onClick={() => {
                                        setRestoreError(NO_ERROR);
                                        setShowDeleted(!showDeleted);
                                    }}
                                >
                                    {showDeleted ? "Back to entries" : "Deleted entries"}
                                </Button>
                            </Box>
                        </VStack>
                    </Card.Body>
                </Card.Root>

                {isLoading && (
                    <Box textAlign="center" py={SPACING.lg}>
                        <Spinner size="md" color="blue.400" />
                    </Box>
                )}

                {error !== null && (
                    <Card.Root {...CARD_STYLES.secondary}>
                        <Card.Body p={SPACING.lg}>
                            <Text color="red.500" fontSize="sm">{error}</Text>
                        </Card.Body>
                    </Card.Root>
                )}

                {showDeleted && restoreError !== null && (
                    <Text color="red.500" fontSize="sm" role="alert">{restoreError}</Text>
                )}

                {!isLoading && error === null && results.length > 0 && (
                    <Card.Root {...CARD_STYLES.main}>
                        <Card.Body p={SPACING.lg}>
                            <VStack gap={SPACING.sm} align="stretch">
                                {results.map((entry, index) => (
                                    <SearchResultRow
                                        key={entry.id || index}
                                        entry={entry}
                                        deleted={showDeleted}
                                        restoringId={restoringId}
                                        restoreBlocked={restoringId !== null || isLoadingMore}
                                        onRestore={handleRestore}
                                        onOpen={handleEntryLinkClick}
                                    />
                                ))}
                            </VStack>
                        </Card.Body>
                    </Card.Root>
                )}

                {!isLoading && error === null && hasMore && !isLoadingMore && restoringId === null && (
                    <Box textAlign="center">
                        <Button colorPalette="blue" size="md" px={8} borderRadius="xl" onClick={handleLoadMore}>
                            Load more
                        </Button>
                    </Box>
                )}

                {isLoadingMore && (
                    <Box textAlign="center" py={SPACING.lg}>
                        <Spinner size="md" color="blue.400" />
                    </Box>
                )}

                {!isLoading && !isLoadingMore && error === null && results.length > 0 && !hasMore && (
                    <Card.Root {...CARD_STYLES.secondary}>
                        <Card.Body p={SPACING.lg}>
                            <Text {...TEXT_STYLES.helper} textAlign="center">
                                {showDeleted ? "All matching deleted entries are displayed." : "All matching entries are displayed."}
                            </Text>
                        </Card.Body>
                    </Card.Root>
                )}

                {!isLoading && error === null && (pattern.trim() !== "" || showDeleted) && results.length === 0 && (
                    <Card.Root {...CARD_STYLES.secondary}>
                        <Card.Body p={SPACING.lg}>
                            <Text {...TEXT_STYLES.helper} textAlign="center">
                                {showDeleted
                                    ? (pattern.trim() !== "" ? "No deleted entries match your search." : "There are no deleted entries.")
                                    : "No entries match your search."}
                            </Text>
                        </Card.Body>
                    </Card.Root>
                )}

                {!isLoading && !isLoadingMore && error === null && !showDeleted && results.length > 0 && (
                    <Box textAlign="center">
                        <Button
                            colorPalette="teal"
                            size="md"
                            px={8}
                            borderRadius="xl"
                            onClick={handleCopy}
                            loading={isCopying}
                            loadingText="Copying..."
                        >
                            Copy as JSON
                        </Button>
                        {copyStatus === COPY_STATUS_SUCCESS && (
                            <Text fontSize="sm" color="teal.600" mt={2}>
                                Copied to clipboard!
                            </Text>
                        )}
                        {copyStatus === COPY_STATUS_ERROR && (
                            <Text fontSize="sm" color="red.500" mt={2}>
                                Failed to copy to clipboard.
                            </Text>
                        )}
                    </Box>
                )}
            </VStack>
        </Container>
    );
}
