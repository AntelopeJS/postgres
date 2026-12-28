/**
 * How many ranges of forgotten `reqId`s are kept apart before the two oldest become one.
 * An id between two of them was never read, and joining them refuses it from then on.
 */
const FORGOTTEN_RANGES = 1024;

/** A run of `reqId`s whose endings were all dropped, so each is refused rather than re-opened. */
interface ForgottenRange {
  readonly lowest: number;
  readonly highest: number;
}

/** In ascending order, with an id that never ended between each two. */
const forgotten: ForgottenRange[] = [];

/** A `reqId` the registry no longer holds because its ending was evicted, not because it is new. */
export function WasForgotten(reqId: number): boolean {
  return forgotten.some(
    ({ lowest, highest }) => reqId >= lowest && reqId <= highest,
  );
}

/** Adds a `reqId` whose ending has been dropped to the run it extends, or starts one with it. */
export function Evicted(reqId: number) {
  if (WasForgotten(reqId)) {
    return;
  }
  const next = forgotten.filter(({ highest }) => highest < reqId).length;
  const below = forgotten[next - 1]?.highest === reqId - 1;
  const above = forgotten[next]?.lowest === reqId + 1;
  const joined: ForgottenRange = {
    lowest: below ? forgotten[next - 1].lowest : reqId,
    highest: above ? forgotten[next].highest : reqId,
  };
  forgotten.splice(
    below ? next - 1 : next,
    Number(below) + Number(above),
    joined,
  );
  if (forgotten.length > FORGOTTEN_RANGES) {
    const [oldest, second] = forgotten;
    forgotten.splice(0, 2, { lowest: oldest.lowest, highest: second.highest });
  }
}
