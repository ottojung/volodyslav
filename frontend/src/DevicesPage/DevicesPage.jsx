import React, { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Button, Card, Container, Heading, HStack, Input, Spinner, Text, VStack } from "@chakra-ui/react";
import { addDevice, fetchDevices, removeDevice } from "./api.js";

/** @type {import('./api.js').DevicesResponse | null} */
const NO_LISTING = null;
/** @type {import('./api.js').AddedDevice | null} */
const NOTHING_ADDED = null;

/**
 * The devices of this folder on vau.place. An owner device can add and remove them.
 * @returns {React.JSX.Element}
 */
export default function DevicesPage() {
    const [listing, setListing] = useState(NO_LISTING);
    const [error, setError] = useState("");
    const [label, setLabel] = useState("");
    const [owner, setOwner] = useState(false);
    const [added, setAdded] = useState(NOTHING_ADDED);
    const [busy, setBusy] = useState(false);

    const load = useCallback(() => {
        fetchDevices().then(setListing, (e) => setError(String(e.message ?? e)));
    }, []);
    useEffect(load, [load]);

    const handleAdd = () => {
        setBusy(true);
        setError("");
        addDevice({ label, owner })
            .then((made) => { setAdded(made); setLabel(""); setOwner(false); load(); })
            .catch((e) => setError(String(e.message ?? e)))
            .finally(() => setBusy(false));
    };

    /** @param {string} device */
    const handleRemove = (device) => {
        if (!globalThis.confirm(`Stop device ${device} from writing? Its entries stay.`)) return;
        removeDevice(device).then(load, (e) => setError(String(e.message ?? e)));
    };

    return (
        <Container maxW="2xl" py={6}>
            <VStack gap={6} align="stretch">
                <HStack justify="space-between">
                    <Heading size="lg">Devices</Heading>
                    <Link to="/"><Button variant="ghost" size="sm">← Back</Button></Link>
                </HStack>
                {error !== "" && <Text color="red.500">{error}</Text>}
                {listing === null && error === "" && <Spinner />}
                {listing !== null && (
                    <Card.Root shadow="md" borderRadius="xl">
                        <Card.Body>
                            <VStack gap={3} align="stretch">
                                {listing.devices.length === 0 && <Text fontSize="sm">No device has synchronized yet.</Text>}
                                {listing.devices.map(({ device, label: name, self }) => (
                                    <HStack key={device} justify="space-between">
                                        <Text>{name || device}{self ? " (this device)" : ""}</Text>
                                        {listing.owner && !self && (
                                            <Button size="xs" variant="outline" colorPalette="red" onClick={() => handleRemove(device)}>
                                                Remove
                                            </Button>
                                        )}
                                    </HStack>
                                ))}
                            </VStack>
                        </Card.Body>
                    </Card.Root>
                )}
                {listing?.owner === true && (
                    <Card.Root shadow="md" borderRadius="xl">
                        <Card.Body>
                            <VStack gap={3} align="stretch">
                                <Heading size="sm">Add a device</Heading>
                                <label htmlFor="new-device-label" style={{ fontSize: "0.875rem" }}>Name</label>
                                <Input id="new-device-label" value={label} onChange={(e) => setLabel(e.target.value)} placeholder="e.g. laptop" />
                                <label style={{ fontSize: "0.875rem" }}>
                                    <input type="checkbox" checked={owner} onChange={(e) => setOwner(e.target.checked)} />
                                    {" "}It can add and remove devices too
                                </label>
                                <Button size="sm" alignSelf="flex-start" onClick={handleAdd} loading={busy} disabled={label.trim() === ""}>
                                    Make link
                                </Button>
                                {added !== null && (
                                    <VStack gap={1} align="stretch">
                                        <Text fontSize="sm">
                                            Open this link once on the new device, before {added.expires.slice(0, 10)}. Anyone with it can join.
                                        </Text>
                                        <Input readOnly value={added.link} onFocus={(e) => e.target.select()} />
                                    </VStack>
                                )}
                            </VStack>
                        </Card.Body>
                    </Card.Root>
                )}
            </VStack>
        </Container>
    );
}
