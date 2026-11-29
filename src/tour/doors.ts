interface Door {
  a: string;
  b: string;
}

/**
 * Where each doorway of a room leads in the tour. A skipped room is walked straight through:
 * its doorway leads to the next rooms beyond it that are part of the tour.
 */
export function doorsFrom<C extends Door>(
  builder: { rooms: { id: string; planOnly?: boolean }[]; connections: C[] },
  roomId: string,
) {
  const skipped = new Set(builder.rooms.filter((r) => r.planOnly).map((r) => r.id));
  const other = (c: Door, id: string) => (c.a === id ? c.b : c.a);
  const doors: { door: C; to: string; shift: number }[] = [];
  const direct = new Set(
    builder.connections
      .filter((c) => c.a === roomId || c.b === roomId)
      .map((c) => other(c, roomId))
      .filter((id) => !skipped.has(id)),
  );
  for (const door of builder.connections) {
    if (door.a !== roomId && door.b !== roomId) continue;
    const first = other(door, roomId);
    if (!skipped.has(first)) {
      doors.push({ door, to: first, shift: 0 });
      continue;
    }
    // Walk on through skipped rooms until rooms that are in the tour.
    const seen = new Set([roomId, first]);
    const queue = [first];
    const beyond: string[] = [];
    while (queue.length) {
      const at = queue.shift()!;
      for (const c of builder.connections) {
        if (c.a !== at && c.b !== at) continue;
        const next = other(c, at);
        if (seen.has(next)) continue;
        seen.add(next);
        if (skipped.has(next)) queue.push(next);
        else if (!direct.has(next) && !doors.some((d) => d.to === next)) beyond.push(next);
      }
    }
    beyond.forEach((to, i) => doors.push({ door, to, shift: i - (beyond.length - 1) / 2 }));
  }
  return doors;
}
