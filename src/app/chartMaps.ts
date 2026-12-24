// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/** The largest US state FIPS code (US territories included); larger numeric ids can only be countries. */
const MAX_US_FIPS = 78;

/**
 * Flint picks a choropleth's base map from its ids, and treats any bare number as a US state FIPS code,
 * so a world map keyed by ISO 3166-1 numeric codes (4 = Afghanistan, … 894 = Zambia) is drawn as US
 * states. Unless the chart already chose a region, an id beyond the FIPS range selects the world map.
 */
export function choroplethRegion(chartType: string, encodings: Record<string, { field?: string } | undefined>,
    rows: Record<string, unknown>[], chartProperties?: Record<string, unknown>): Record<string, unknown> | undefined {
    if (chartType !== 'Choropleth' || (chartProperties?.region && chartProperties.region !== 'auto')) return chartProperties;
    const field = encodings.id?.field;
    if (!field) return chartProperties;
    const countryCodes = rows.some(row => {
        const value = row[field];
        const number = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : NaN;
        return Number.isFinite(number) && number > MAX_US_FIPS;
    });
    return countryCodes ? { ...chartProperties, region: 'world' } : chartProperties;
}
