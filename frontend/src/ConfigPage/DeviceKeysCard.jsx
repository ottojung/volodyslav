import React, { useState } from "react";
import { Button, Card, Field, Heading, Input, Text, VStack } from "@chakra-ui/react";
import { useToast } from "../toast.jsx";
import { DEVICE_KEYS, isBrowserBuild, readDeviceKey, writeDeviceKey } from "../engine/device_keys.js";
import { applyDeviceKeys } from "../engine/bridge.js";

/**
 * The AI keys of this device, in the browser build only. They are never synced.
 * @returns {React.JSX.Element | null}
 */
export function DeviceKeysCard() {
    const toast = useToast();
    const [values, setValues] = useState(() =>
        Object.fromEntries(DEVICE_KEYS.map(({ storage }) => [storage, readDeviceKey(storage)]))
    );
    if (!isBrowserBuild()) return null;

    const handleSave = async () => {
        for (const { storage } of DEVICE_KEYS) writeDeviceKey(storage, values[storage] ?? "");
        // The engine running in this tab takes them at once; otherwise its next start reads them.
        const applied = await applyDeviceKeys();
        toast({
            title: "Keys saved on this device",
            description: applied ? "They are used from now on." : "Reload the page to use them.",
            status: "success",
            duration: 4000,
            isClosable: true,
        });
    };

    return (
        <Card.Root shadow="md" borderRadius="xl">
            <Card.Body>
                <VStack gap={4} align="stretch">
                    <Heading size="sm">AI keys on this device</Heading>
                    <Text fontSize="sm" color="gray.500">
                        These stay in this browser and are not sent to your other devices.
                    </Text>
                    {DEVICE_KEYS.map(({ storage, label }) => (
                        <Field.Root key={storage}>
                            <label htmlFor={`device-key-${storage}`} style={{ fontSize: "0.875rem" }}>{label}</label>
                            <Input
                                id={`device-key-${storage}`}
                                type="password"
                                autoComplete="off"
                                value={values[storage] ?? ""}
                                onChange={(e) => setValues({ ...values, [storage]: e.target.value })}
                            />
                        </Field.Root>
                    ))}
                    <Button size="sm" alignSelf="flex-start" onClick={handleSave}>
                        Save keys
                    </Button>
                </VStack>
            </Card.Body>
        </Card.Root>
    );
}
