const WINDOW_MS = 15 * 60_000;
/** Failures allowed for one username from one address. */
const MAX_PER_USERNAME = 5;
/** Failures allowed from one address over all usernames. Higher, as a household shares one. */
const MAX_PER_ADDRESS = 20;
/** Sign-ups allowed from one address. Enough for a household to set up its accounts together. */
const MAX_SIGN_UPS = 10;
const MAX_RECORDS = 10_000;

interface AttemptRecord {
  count: number;
  endsAt: number;
}

/**
 * The part of an address its owner can't easily change. An IPv6 connection usually has a whole /64
 * to pick from, so that counts as one address, except on a local network (fc00::/7 and fe80::/10),
 * where the neighbors share one.
 */
function networkOf(address: string): string {
  const ip = address.toLowerCase().replace(/^::ffff:(?=\d+\.)/, "");
  if (!ip.includes(":") || /^f[cde]/.test(ip)) return ip;
  const [head = "", tail] = ip.split("::");
  const groups = head ? head.split(":") : [];
  if (tail !== undefined) while (groups.length < 8 - tail.split(":").length) groups.push("0");
  return groups
    .slice(0, 4)
    .map((group) => group.replace(/^0+(?=.)/, ""))
    .join(":");
}

interface LimiterOptions {
  now?: () => number;
  maxRecords?: number;
}

/** Counts attempts in memory, in a bounded number of records. */
class AttemptCounter {
  private readonly now: () => number;
  private readonly maxRecords: number;
  /** Every window is as long, so the first record is always the next to end. */
  private readonly records = new Map<string, AttemptRecord>();

  constructor(options: LimiterOptions) {
    this.now = options.now ?? Date.now;
    this.maxRecords = options.maxRecords ?? MAX_RECORDS;
  }

  get size(): number {
    return this.records.size;
  }

  /**
   * Counts an attempt under every key, unless one is at its limit. Returns 0, or how many
   * milliseconds to wait if the attempt is refused, which isn't counted.
   */
  start(limits: { key: string; max: number }[]): number {
    const now = this.now();
    for (const [key, record] of this.records) {
      if (record.endsAt > now) break;
      this.records.delete(key);
    }
    const waits = limits.map(({ key, max }) => {
      const record = this.records.get(key);
      return record && record.count >= max ? record.endsAt - now : 0;
    });
    const wait = Math.max(...waits);
    if (wait > 0) return wait;
    for (const { key } of limits) this.count(key, now);
    return 0;
  }

  clear(key: string): void {
    this.records.delete(key);
  }

  takeBack(key: string): void {
    const record = this.records.get(key);
    if (!record) return;
    record.count--;
    if (record.count <= 0) this.records.delete(key);
  }

  private count(key: string, now: number): void {
    const record = this.records.get(key);
    if (record) {
      record.count++;
      return;
    }
    const oldest = this.records.keys().next();
    if (this.records.size >= this.maxRecords && !oldest.done) this.records.delete(oldest.value);
    this.records.set(key, { count: 1, endsAt: now + WINDOW_MS });
  }
}

/**
 * Counts failed sign-ins. Failures never count against a username everywhere, because anyone could
 * then lock its owner out.
 */
export class SignInLimiter {
  private readonly failures: AttemptCounter;

  constructor(options: LimiterOptions = {}) {
    this.failures = new AttemptCounter(options);
  }

  get size(): number {
    return this.failures.size;
  }

  /**
   * Counts an attempt as failed until `succeed` takes it back, so a burst sent at once can't slip
   * through while the first passwords are checked. Returns 0, or how many milliseconds to wait if
   * the attempt is refused, which isn't counted.
   */
  start(address: string, username: string): number {
    const network = networkOf(address);
    return this.failures.start([
      { key: network, max: MAX_PER_ADDRESS },
      { key: `${network} ${username}`, max: MAX_PER_USERNAME },
    ]);
  }

  /**
   * Clears the username's failures from this address. The address keeps its other failures, or a
   * guesser could clear them by signing in to an account of their own.
   */
  succeed(address: string, username: string): void {
    const network = networkOf(address);
    this.failures.clear(`${network} ${username}`);
    this.failures.takeBack(network);
  }
}

/** Counts sign-ups. Its records are its own, so a flood of them can't push out failed sign-ins. */
export class SignUpLimiter {
  private readonly signUps: AttemptCounter;

  constructor(options: LimiterOptions = {}) {
    this.signUps = new AttemptCounter(options);
  }

  /** Counts a sign-up. Returns 0, or how many milliseconds to wait if it is refused. */
  start(address: string): number {
    return this.signUps.start([{ key: networkOf(address), max: MAX_SIGN_UPS }]);
  }
}
