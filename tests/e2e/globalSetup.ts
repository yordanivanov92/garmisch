import { ensureFixtureMap } from '../fixtures/makeFixtures';

/** Playwright global setup: (re)writes the fixture map when its generator has changed. */
export default function globalSetup(): void {
  ensureFixtureMap();
}
