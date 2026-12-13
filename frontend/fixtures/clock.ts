// "Now" for every fixture date, so lists and relative times stay the same between runs. Its own
// module, so api/connect.ts can pin the clock without loading the fixture data.
export const fixtureNow = Date.UTC(2026, 11, 7, 11, 0)
