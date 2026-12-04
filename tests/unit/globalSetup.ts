import { ensureFixtureMap } from '../fixtures/makeFixtures';

/** Vitest global setup: (re)writes the fixture map when its generator has changed. */
export default function setup(): void {
  ensureFixtureMap();
}
