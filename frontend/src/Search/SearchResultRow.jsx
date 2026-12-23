import React from "react";
import { Link } from "react-router-dom";
import { VStack, Text, Box, HStack, Badge, Button } from "@chakra-ui/react";
import { formatRelativeDate } from "../DescriptionEntry/utils.js";
import { getEntryParsed } from "../DescriptionEntry/entry.js";
import { CARD_STYLES, TEXT_STYLES } from "../DescriptionEntry/styles.js";

/**
 * @typedef {import('../DescriptionEntry/entry.js').Entry} Entry
 */

/**
 * One row of the Search page's results.
 *
 * A row of the normal list links to the entry's detail page. A row of the
 * deleted list is not a link and has a Restore button instead.
 *
 * @param {object} props
 * @param {Entry} props.entry
 * @param {boolean} props.deleted - Whether the row is in the deleted list.
 * @param {string|null} props.restoringId - The id being restored, if any.
 * @param {boolean} props.restoreBlocked - Whether Restore is unavailable for now, as while a restore or a page load runs.
 * @param {(id: string) => void} props.onRestore
 * @param {() => void} props.onOpen - Called when the row's link is followed.
 * @returns {React.JSX.Element}
 */
export default function SearchResultRow({ entry, deleted, restoringId, restoreBlocked, onRestore, onOpen }) {
    const { type: entryType, description: entryDescription } = getEntryParsed(entry);
    const row = (
        <HStack justify="space-between" align="flex-start">
            <VStack align="flex-start" gap={1} flex={1}>
                <HStack gap={2}>
                    <Badge colorPalette="blue" variant="subtle">{entryType}</Badge>
                    <Text {...TEXT_STYLES.entryMeta}>
                        {formatRelativeDate(entry.date)}
                    </Text>
                </HStack>
                <Text {...TEXT_STYLES.entryText}>{entryDescription}</Text>
            </VStack>
            {deleted && (
                <Button
                    size="sm"
                    colorPalette="blue"
                    onClick={() => onRestore(entry.id)}
                    loading={restoringId === entry.id}
                    disabled={restoreBlocked}
                    aria-label={`Restore ${entryType} ${entryDescription}`}
                >
                    Restore
                </Button>
            )}
        </HStack>
    );
    if (deleted) {
        return <Box {...CARD_STYLES.entry}>{row}</Box>;
    }
    return (
        <Link
            to={`/entry/${entry.id}`}
            state={{ entry }}
            onClick={onOpen}
            style={{ textDecoration: "none", color: "inherit", display: "block" }}
        >
            <Box
                {...CARD_STYLES.entry}
                cursor="pointer"
                _hover={{ bg: "gray.100" }}
            >
                {row}
            </Box>
        </Link>
    );
}
