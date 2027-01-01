import React, { useState } from "react";
import { Button, Card, Heading, Input, Text, VStack } from "@chakra-ui/react";
import { addDevice } from "./api.js";

/** @type {import('./api.js').AddedDevice | null} */
const NOTHING_ADDED = null;

/** The value of the "Continues" choice that makes a new device. */
const NEW_DEVICE = "";

/**
 * "Add a device", and with a device to continue, "Restore device"
 * (`docs/specs/skrynia-grants-and-devices.md`, "Joining a device", "Restoring a device
 * whose installation lost its data").
 * @param {{ devices: import('./api.js').DeviceListing[], onAdded: () => void, onError: (message: string) => void }} props
 * @returns {React.JSX.Element}
 */
export function AddDeviceCard({ devices, onAdded, onError }) {
    const [label, setLabel] = useState("");
    const [owner, setOwner] = useState(false);
    const [browser, setBrowser] = useState(true);
    const [restoreFrom, setRestoreFrom] = useState(NEW_DEVICE);
    const [added, setAdded] = useState(NOTHING_ADDED);
    const [addedForBrowser, setAddedForBrowser] = useState(true);
    const [busy, setBusy] = useState(false);
    // A disconnected device stays listed: a restore that stopped after disconnecting the
    // old device and before making the link is made again from here (`inviteDevice` takes
    // an already disconnected and frozen device as it is).
    const restorable = devices.filter((d) => !d.self);
    const restoring = restoreFrom !== NEW_DEVICE;

    const handleAdd = () => {
        if (restoring && !globalThis.confirm(`Make a restore link for ${restoreFrom}? ` +
            "That device is disconnected for good now, and the device that opens the link continues it. " +
            `Entries saved on ${restoreFrom} but not sent yet will never reach vau.place, ` +
            "and its cache folder on vau.place, if it has one, is emptied.")) return;
        setBusy(true);
        onError("");
        const request = { label, owner, browser, ...(restoring ? { restoreFrom } : {}) };
        addDevice(request)
            .then((made) => {
                setAdded(made);
                setAddedForBrowser(request.browser);
                setLabel("");
                setOwner(false);
                setBrowser(true);
                setRestoreFrom(NEW_DEVICE);
                onAdded();
            })
            .catch((e) => onError(String(e.message ?? e)))
            .finally(() => setBusy(false));
    };

    return (
        <Card.Root shadow="md" borderRadius="xl">
            <Card.Body>
                <VStack gap={3} align="stretch">
                    <Heading size="sm">Add a device</Heading>
                    <label htmlFor="new-device-label" style={{ fontSize: "0.875rem" }}>Name</label>
                    <Input id="new-device-label" value={label} onChange={(e) => setLabel(e.target.value)} placeholder="e.g. laptop" />
                    <fieldset style={{ fontSize: "0.875rem" }}>
                        <legend>It is</legend>
                        <label>
                            <input type="radio" name="new-device-kind" checked={browser} onChange={() => setBrowser(true)} />
                            {" "}a browser
                        </label>
                        {" "}
                        <label>
                            <input type="radio" name="new-device-kind" checked={!browser} onChange={() => setBrowser(false)} />
                            {" "}a computer running Volodyslav (volodyslav join)
                        </label>
                    </fieldset>
                    <label style={{ fontSize: "0.875rem" }}>
                        <input type="checkbox" checked={owner} onChange={(e) => setOwner(e.target.checked)} />
                        {" "}It can add and disconnect devices too
                    </label>
                    <label htmlFor="new-device-restore" style={{ fontSize: "0.875rem" }}>Continues</label>
                    <select id="new-device-restore" value={restoreFrom} onChange={(e) => setRestoreFrom(e.target.value)}>
                        <option value={NEW_DEVICE}>nothing: a new device</option>
                        {restorable.map((d) => (
                            <option key={d.device} value={d.device}>
                                {d.label || d.device}{d.cache.startsWith("disconnected") ? " (disconnected)" : ""}, whose data was lost
                            </option>
                        ))}
                    </select>
                    <Button size="sm" alignSelf="flex-start" onClick={handleAdd} loading={busy} disabled={label.trim() === ""}>
                        {restoring ? "Make restore link" : "Make link"}
                    </Button>
                    {added !== null && (
                        <VStack gap={1} align="stretch">
                            <Text fontSize="sm">
                                Open this link once on the new device, before {added.expires.slice(0, 10)}. Anyone with it can join.
                            </Text>
                            <Input readOnly value={added.link} onFocus={(e) => e.target.select()} />
                            {addedForBrowser && added.cacheRefused === null && (
                                <Text fontSize="sm">
                                    Open it in a browser. A computer running volodyslav join that opens it gets a cache
                                    folder on vau.place it never uses, which takes room from the others until the device
                                    is disconnected; make a computer&apos;s link for one instead.
                                </Text>
                            )}
                            {added.cacheRefused !== null && (
                                <Text fontSize="sm">
                                    This browser joins without a cache folder on vau.place: {added.cacheRefused}.
                                    {" "}You can add one later with “Add cache folder” above.
                                </Text>
                            )}
                        </VStack>
                    )}
                </VStack>
            </Card.Body>
        </Card.Root>
    );
}
