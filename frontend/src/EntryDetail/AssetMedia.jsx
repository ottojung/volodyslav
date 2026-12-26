import React, { useEffect, useState } from "react";
import { Box, Image, Text } from "@chakra-ui/react";

/** What the page shows in place of a photo or recording that only vau.place holds now. */
export const NEEDS_VAU_PLACE_TEXT = "Needs vau.place";

/**
 * Whether a photo or recording that failed to load failed because it is kept on
 * vau.place only and vau.place cannot be reached: the engine answers its URL with 503
 * and `needsVauPlace` (`docs/specs/skrynia-local-storage-limit.md`, "Media").
 * @param {string} url
 * @returns {Promise<boolean>}
 */
export async function needsVauPlace(url) {
    try {
        const response = await fetch(url);
        if (response.status !== 503) return false;
        const body = await response.json();
        return body !== null && typeof body === "object" && body.needsVauPlace === true;
    } catch {
        return false;
    }
}

/**
 * The state of one photo or recording: whether it waits for vau.place, a handler for
 * the element's `error` event, and a count that changes each time the browser comes
 * back online while it waits, to load the element again.
 * @param {string} url
 * @returns {{ waiting: boolean, onError: () => void, attempt: number }}
 */
function useNeedsVauPlace(url) {
    const [waiting, setWaiting] = useState(false);
    const [attempt, setAttempt] = useState(0);
    useEffect(() => {
        if (!waiting) return undefined;
        const retry = () => {
            setWaiting(false);
            setAttempt((count) => count + 1);
        };
        window.addEventListener("online", retry);
        return () => window.removeEventListener("online", retry);
    }, [waiting]);
    const onError = () => {
        needsVauPlace(url).then((needs) => { if (needs) setWaiting(true); });
    };
    return { waiting, onError, attempt };
}

/**
 * @param {{ height?: string }} props
 * @returns {React.JSX.Element}
 */
function NeedsVauPlacePlaceholder({ height }) {
    return (
        <Box
            role="status"
            h={height}
            w="100%"
            borderRadius="md"
            bg="gray.100"
            display="flex"
            alignItems="center"
            justifyContent="center"
            p={2}
        >
            <Text fontSize="xs" color="gray.600" textAlign="center">{NEEDS_VAU_PLACE_TEXT}</Text>
        </Box>
    );
}

/**
 * A photo, or a placeholder while it is kept on vau.place only and vau.place cannot be
 * reached.
 * @param {{ url: string, alt: string }} props
 * @returns {React.JSX.Element}
 */
export function AssetImage({ url, alt }) {
    const { waiting, onError, attempt } = useNeedsVauPlace(url);
    if (waiting) return <NeedsVauPlacePlaceholder height="120px" />;
    return (
        <Image key={attempt} src={url} alt={alt} objectFit="cover" borderRadius="md" w="100%" h="120px" onError={onError} />
    );
}

/**
 * A recording's player, or a placeholder while it is kept on vau.place only and
 * vau.place cannot be reached.
 * @param {{ url: string }} props
 * @returns {React.JSX.Element}
 */
export function AssetAudio({ url }) {
    const { waiting, onError, attempt } = useNeedsVauPlace(url);
    if (waiting) return <NeedsVauPlacePlaceholder height="40px" />;
    return <audio key={attempt} controls style={{ width: "100%" }} src={url} onError={onError} />;
}
