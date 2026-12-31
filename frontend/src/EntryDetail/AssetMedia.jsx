import React, { useEffect, useRef, useState } from "react";
import { Box, Image, Text } from "@chakra-ui/react";
import { useOnlineRetry } from "../online_retry.js";

/** What the page shows in place of a photo or recording that only vau.place holds now. */
export const NEEDS_VAU_PLACE_TEXT = "Needs vau.place";

/**
 * Why a photo or recording failed to load, asked of its URL once more: `needs` when it
 * is kept on vau.place only and vau.place cannot be reached (the engine answers 503 and
 * `needsVauPlace`, `docs/specs/skrynia-local-storage-limit.md`, "Media"), `ok` when the
 * URL answers now, and `other` for any other failure. On `ok` the body is not read, so
 * the bytes are not downloaded twice: the engine has them back by then, and the element
 * loads them itself.
 * @param {string} url
 * @returns {Promise<'needs' | 'ok' | 'other'>}
 */
export async function probeAsset(url) {
    const controller = new AbortController();
    try {
        const response = await fetch(url, { signal: controller.signal });
        if (response.ok) {
            controller.abort();
            return "ok";
        }
        if (response.status !== 503) return "other";
        const body = await response.json();
        return body !== null && typeof body === "object" && body.needsVauPlace === true ? "needs" : "other";
    } catch {
        return "other";
    }
}

/**
 * Whether a photo or recording that failed to load failed because it is kept on
 * vau.place only and vau.place cannot be reached.
 * @param {string} url
 * @returns {Promise<boolean>}
 */
export async function needsVauPlace(url) {
    return (await probeAsset(url)) === "needs";
}

/**
 * The state of one photo or recording: whether it waits for vau.place, handlers for the
 * element's `error` and load events, and a count that changes each time the element is
 * to load again: when vau.place may be back (`useOnlineRetry`), or once when its URL
 * answers after the element failed, as when vau.place did not answer in time.
 * @param {string} url
 * @returns {{ waiting: boolean, onError: () => void, onLoad: () => void, attempt: number }}
 */
function useNeedsVauPlace(url) {
    const [waiting, setWaiting] = useState(false);
    const [loaded, setLoaded] = useState(false);
    const [reloads, setReloads] = useState(0);
    const reloadedSinceLoad = useRef(false);
    const retries = useOnlineRetry(waiting, loaded);
    useEffect(() => {
        if (retries > 0) setWaiting(false);
    }, [retries]);
    const onError = () => {
        setLoaded(false);
        probeAsset(url).then((outcome) => {
            if (outcome === "needs") setWaiting(true);
            if (outcome === "ok" && !reloadedSinceLoad.current) {
                reloadedSinceLoad.current = true;
                setReloads((count) => count + 1);
            }
        });
    };
    const onLoad = () => {
        reloadedSinceLoad.current = false;
        setLoaded(true);
    };
    return { waiting, onError, onLoad, attempt: retries * 1000 + reloads };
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
    const { waiting, onError, onLoad, attempt } = useNeedsVauPlace(url);
    if (waiting) return <NeedsVauPlacePlaceholder height="120px" />;
    return (
        <Image key={attempt} src={url} alt={alt} objectFit="cover" borderRadius="md" w="100%" h="120px" onError={onError} onLoad={onLoad} />
    );
}

/**
 * A recording's player, or a placeholder while it is kept on vau.place only and
 * vau.place cannot be reached.
 * @param {{ url: string }} props
 * @returns {React.JSX.Element}
 */
export function AssetAudio({ url }) {
    const { waiting, onError, onLoad, attempt } = useNeedsVauPlace(url);
    if (waiting) return <NeedsVauPlacePlaceholder height="40px" />;
    return <audio key={attempt} controls style={{ width: "100%" }} src={url} onError={onError} onLoadedMetadata={onLoad} />;
}
