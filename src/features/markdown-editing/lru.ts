// Moves key to most-recently-used position and returns its value if present.
export function touchLru<Key, Value>(map: Map<Key, Value>, key: Key): Value | undefined {
    const value = map.get(key);
    if (value === undefined) return undefined;
    map.delete(key);
    map.set(key, value);
    return value;
}

// Inserts or updates key at most-recently-used position, evicting oldest entries past maxEntries.
export function setLru<Key, Value>(map: Map<Key, Value>, key: Key, value: Value, maxEntries: number): void {
    map.delete(key);
    if (maxEntries <= 0) return;
    while (map.size >= maxEntries) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
    }
    map.set(key, value);
}
