import React, { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Button, Card, Container, Heading, HStack, Spinner, Text, VStack } from "@chakra-ui/react";
import { addCacheFolder, disconnectDevice, fetchDevices, reconnectDevice } from "./api.js";
import { AddDeviceCard } from "./AddDeviceCard.jsx";

/** @type {import('./api.js').DevicesResponse | null} */
const NO_LISTING = null;

/** @type {Record<import('./api.js').CacheStatus, string>} */
const CACHE_WORDS = {
    "none": "no cache folder on vau.place",
    "active": "cache folder on vau.place",
    "disconnected": "disconnected: no device syncs with it",
    "disconnected for good": "disconnected: its access to vau.place was revoked, so it can't be reconnected",
    "grants revoked": "it can no longer reach vau.place",
    "unknown": "",
};

/**
 * What the page says of a device's cache folder. Only an owner device reads the admin
 * objects, so only there does `unknown` mean that vau.place did not answer just now.
 * @param {import('./api.js').CacheStatus} cache
 * @param {boolean} owner
 * @returns {string}
 */
function cacheWords(cache, owner) {
    return owner && cache === "unknown" ? "cache folder not known right now" : CACHE_WORDS[cache];
}

/**
 * The warning for cache caps that no longer fit on vau.place at once, which the room
 * check of an owner device finds when the page opens
 * (`docs/specs/skrynia-grants-and-devices.md`, "Limits").
 * @param {import('./api.js').CacheRoomWarning} room
 * @returns {string}
 */
function cacheRoomWords(room) {
    const mb = (/** @type {number} */ bytes) => Math.ceil(bytes / (1024 * 1024));
    return `The cache folders on vau.place no longer fit at once: they could need ${mb(room.neededBytes)} MB ` +
        `and ${room.neededObjects} objects, and this folder holds at most ${mb(room.limitBytes)} MB and ` +
        `${room.limitObjects} objects. When they fill up, saving to vau.place can fail. ` +
        `Disconnect a browser you no longer use (${room.browsers.join(", ")}).`;
}

/**
 * The devices of this folder on vau.place. An owner device can add, restore, disconnect
 * and reconnect them, and give a browser that joined without one its cache folder.
 * @returns {React.JSX.Element}
 */
export default function DevicesPage() {
    const [listing, setListing] = useState(NO_LISTING);
    const [error, setError] = useState("");
    const [notice, setNotice] = useState("");

    const load = useCallback(() => {
        fetchDevices().then(setListing, (e) => setError(String(e.message ?? e)));
    }, []);
    useEffect(load, [load]);

    /** @param {string} device */
    const handleDisconnect = (device) => {
        if (!globalThis.confirm(`Disconnect device ${device}? No device syncs with it until it is reconnected: ` +
            "the entries it has sent to vau.place stay, and so do the ones other devices already have, " +
            "but entries saved on it from now on don't reach the others, nor theirs it.")) return;
        setError("");
        disconnectDevice(device).then(load, (e) => setError(String(e.message ?? e)));
    };

    /** @param {string} device */
    const handleReconnect = (device) => {
        setError("");
        reconnectDevice(device).then(load, (e) => setError(String(e.message ?? e)));
    };

    /** @param {string} device @param {string} name */
    const handleAddCache = (device, name) => {
        if (!globalThis.confirm(`Give ${name} a cache folder on vau.place? Only a browser uses one.`)) return;
        setError("");
        addCacheFolder(device)
            .then(() => { setNotice(`${name} takes up its cache folder at its next sync.`); load(); })
            .catch((e) => setError(String(e.message ?? e)));
    };

    return (
        <Container maxW="2xl" py={6}>
            <VStack gap={6} align="stretch">
                <HStack justify="space-between">
                    <Heading size="lg">Devices</Heading>
                    <Link to="/"><Button variant="ghost" size="sm">← Back</Button></Link>
                </HStack>
                {error !== "" && <Text color="red.500">{error}</Text>}
                {notice !== "" && <Text fontSize="sm">{notice}</Text>}
                {listing === null && error === "" && <Spinner />}
                {listing !== null && listing.cacheRoom !== undefined && listing.cacheRoom !== null && (
                    <Text color="orange.600" fontSize="sm">{cacheRoomWords(listing.cacheRoom)}</Text>
                )}
                {listing !== null && (
                    <Card.Root shadow="md" borderRadius="xl">
                        <Card.Body>
                            <VStack gap={3} align="stretch">
                                {listing.devices.length === 0 && <Text fontSize="sm">No device has synchronized yet.</Text>}
                                {listing.devices.map(({ device, label: name, self, cache }) => (
                                    <HStack key={device} justify="space-between">
                                        <VStack gap={0} align="start">
                                            <Text>{name || device}{self ? " (this device)" : ""}</Text>
                                            {cacheWords(cache, listing.owner) !== "" && (
                                                <Text fontSize="xs" color="fg.muted">{cacheWords(cache, listing.owner)}</Text>
                                            )}
                                        </VStack>
                                        <HStack gap={2}>
                                            {listing.owner && cache === "none" && (
                                                <Button size="xs" variant="outline" onClick={() => handleAddCache(device, name || device)}>
                                                    Add cache folder
                                                </Button>
                                            )}
                                            {listing.owner && !self && !cache.startsWith("disconnected") && (
                                                <Button size="xs" variant="outline" colorPalette="red" onClick={() => handleDisconnect(device)}>
                                                    Disconnect
                                                </Button>
                                            )}
                                            {listing.owner && !self && cache === "disconnected" && (
                                                <Button size="xs" variant="outline" onClick={() => handleReconnect(device)}>
                                                    Reconnect
                                                </Button>
                                            )}
                                        </HStack>
                                    </HStack>
                                ))}
                            </VStack>
                        </Card.Body>
                    </Card.Root>
                )}
                {listing?.owner === true && (
                    <AddDeviceCard devices={listing.devices} onAdded={load} onError={setError} />
                )}
            </VStack>
        </Container>
    );
}
