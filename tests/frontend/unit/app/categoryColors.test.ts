import { describe, expect, it } from 'vitest';
import * as d3 from 'd3';

import {
    chartCategoryColors, chartColorUse, colorPool, colorScopes, colorUse, contextUses, identityColors, sessionPins, sessionValueColors, solveCategoryColors,
    type CategoryTrace, type ColorUse, type SessionCategoryColors, themeRoles,
} from '../../../../src/app/categoryColors';
import { FLINT_INPUT, assembleVegaChart } from '../../../../src/app/utils';
import { loadGeoSet } from '../../../../src/maps/geography';
import { buildLayer } from '../../../../src/maps/model';
import { parseMapSpec } from '../../../../src/maps/spec';

const DATAWRAPPER = ['#18a1cd', '#c71e1d', '#fa8c00', '#09bb9f', '#15607a', '#009076', '#ffca76', '#1d81a2', '#00dca6', '#c4c4c4', '#ffe59c'];
const ink = { palette: DATAWRAPPER };
const empty = (): SessionCategoryColors => ({ assignment: {}, pins: { byKind: {}, byValue: {} } });
const country = { semanticType: 'Country' };

/** A session as the canvas keeps it: its charts, solved after every change with the last answer as a preference. */
function canvas() {
    const session = empty();
    const charts = new Map<number, { field: string; annotation?: object; values: string[] }>();
    let next = 0;
    const solve = () => {
        const uses = [...charts.values()].map(chart => colorUse(session, chart.field, chart.annotation, chart.values, ink)).filter((use): use is ColorUse => !!use);
        session.assignment = solveCategoryColors(uses, session.assignment);
    };
    return {
        session,
        add(values: string[], field = 'country', annotation: object | null = country) { const id = next++; charts.set(id, { field, annotation: annotation ?? undefined, values }); solve(); return id; },
        remove(id: number) { charts.delete(id); solve(); },
        colors(id: number, trace?: CategoryTrace) {
            const chart = charts.get(id)!;
            return sessionValueColors(session, chart.field, chart.annotation, chart.values, ink, trace).colors ?? {};
        },
    };
}

const use = (field: string, values: string[], semanticType?: string): ColorUse => ({ field, values: values.map(value => value.toLowerCase()), ...(semanticType ? { semanticType } : {}) });

describe('session category colours', () => {
    it('keeps a value\'s colour when a follow-up chart adds others', () => {
        const session = canvas();
        const first = session.add(['China']);
        const second = session.add(['United States', 'China']);
        const third = session.add(['China', 'Japan', 'United States'], 'nation');
        expect(session.colors(second).China).toBe(session.colors(first).China);
        // Countries in another column share colours: shared values and the same semantic type.
        expect(session.colors(third).China).toBe(session.colors(first).China);
        expect(session.colors(third)['United States']).toBe(session.colors(second)['United States']);
        expect(new Set(Object.values(session.colors(third))).size).toBe(3);
    });

    it('gives late values strong, distinct colours rather than the palette\'s pale or grey tail', () => {
        const session = canvas();
        const pool = colorPool(DATAWRAPPER).map(item => item.color);
        expect(pool).not.toContain('#c4c4c4');
        expect(pool).not.toContain('#ffe59c');
        // Too close to an earlier blue to tell apart.
        expect(pool).not.toContain('#1d81a2');
        session.add(['A', 'B', 'C', 'D', 'E', 'F'], 'region', null);
        const late = session.colors(session.add(['A', 'Y', 'Z'], 'region', null));
        for (const color of Object.values(late)) {
            expect(pool).toContain(color);
            expect(d3.hcl(color).c).toBeGreaterThanOrEqual(20);
        }
        expect(new Set(Object.values(late)).size).toBe(3);
    });

    it('never moves a colour still shown when a chart is deleted', () => {
        const session = canvas();
        const first = session.add(['China', 'India', 'United States']);
        const second = session.add(['China', 'Japan']);
        const before = session.colors(second);
        session.remove(first);
        expect(session.colors(second)).toEqual(before);
        // The deleted chart's values free their colours for values that come later.
        const third = session.add(['Brazil', 'China']);
        expect(new Set(Object.values({ ...session.colors(second), ...session.colors(third) })).size).toBe(3);
    });

    it('lets values never drawn together share a colour, and moves one when a chart draws them together', () => {
        const session = canvas();
        const size = colorPool(DATAWRAPPER).length;
        const many = Array.from({ length: size }, (_, index) => `v${index}`);
        const all = session.add(many, 'region', null);
        const alone = session.add(['late'], 'region', null);
        const shared = session.colors(alone).late;
        const owner = Object.entries(session.colors(all)).find(([, color]) => color === shared)![0];
        const together = session.add([owner, 'late'], 'region', null);
        // The solve settles the clash for the whole session: the two now differ, and each keeps one colour in every chart.
        expect(session.colors(together)[owner]).not.toBe(session.colors(together).late);
        expect(session.colors(alone).late).toBe(session.colors(together).late);
        expect(session.colors(all)[owner]).toBe(session.colors(together)[owner]);
    });

    it('moves the value drawn in fewer charts when two that shared a colour meet', () => {
        const session = canvas();
        const many = Array.from({ length: colorPool(DATAWRAPPER).length }, (_, index) => `v${index}`);
        session.add(many, 'region', null);
        session.add(['v0'], 'region', null);
        const alone = session.add(['late'], 'region', null);
        const shared = session.colors(alone).late;
        const together = session.colors(session.add(['v0', 'late'], 'region', null));
        // v0 is in three charts, late in two: late moves.
        expect(together.v0).toBe(shared);
        expect(together.late).not.toBe(shared);
    });

    it('solves the same uses to the same colours, whatever their order', () => {
        const uses = [use('country', ['China', 'India'], 'Country'), use('nation', ['Japan', 'China'], 'Country'), use('segment', ['Consumer', 'Corporate'], 'Category')];
        expect(solveCategoryColors([...uses].reverse())).toEqual(solveCategoryColors(uses));
    });

    it('links fields that share values and a semantic type or a name, and nothing else', () => {
        const linked = (a: ColorUse, b: ColorUse) => colorScopes([a, b]).length === 1;
        expect(linked(use('source_country', ['China', 'Germany', 'Mexico'], 'Country'), use('dest_country', ['Mexico', 'China', 'Canada'], 'Country'))).toBe(true);
        // A few of many: at least half of the smaller set.
        expect(linked(use('exporter', ['China', 'Germany'], 'Country'), use('country', ['China', 'Germany', 'India', 'Japan', 'Mexico'], 'Country'))).toBe(true);
        // One shared value with a different type and name: Georgia the state and Georgia the country stay apart.
        expect(linked(use('state', ['Alabama', 'Florida', 'Georgia'], 'State'), use('nation', ['Armenia', 'Azerbaijan', 'Georgia'], 'Country'))).toBe(false);
        // The same column typed two ways in two tables.
        expect(linked(use('region', ['East', 'West', 'North'], 'Region'), use('region', ['East', 'West'], 'Category'))).toBe(true);
        // Shared values alone are not enough.
        expect(linked(use('grade', ['A', 'B']), use('blood_type', ['A', 'B', 'AB', 'O']))).toBe(false);
        // Linked fields give a shared value one colour.
        const solved = solveCategoryColors([use('source_country', ['China', 'Germany'], 'Country'), use('dest_country', ['Germany', 'China', 'Mexico'], 'Country')]);
        expect(solved['source_country|Country'].china).toBe(solved['dest_country|Country'].china);
    });

    it('links a map\'s or app\'s fields to the session\'s, so they take the session\'s colours', () => {
        // The canvas solved areas typed Category; an app draws them from SQL with no type.
        const session = solveCategoryColors([use('area', ['Theory', 'Optimization', 'Applications'], 'Category'), use('area', ['Theory', 'Deep Learning'], 'Category')]);
        const app = use('area', ['Deep Learning', 'Theory']);
        const linked = solveCategoryColors([app, ...contextUses(session)], session);
        expect(linked['area|']).toEqual({ 'deep learning': session['area|Category']['deep learning'], theory: session['area|Category'].theory });
        // Context takes no ranks of its own: the session's answer is left as it was.
        expect(linked['area|Category']).toEqual(session['area|Category']);
    });

    it('brings a field the charts no longer draw into line with the fields they do, so an app reading it agrees', () => {
        // A chart first drew `group` before its semantic type arrived, then as Category beside a second chart.
        const stored = { 'group|': { rural: 0, urban: 1 }, 'group|Category': { boys: 0, girls: 1, rural: 2, urban: 3 } };
        const session = solveCategoryColors([use('group', ['Boys', 'Girls'], 'Category'), use('group', ['Rural', 'Urban'], 'Category')], stored);
        expect(session['group|']).toEqual({ rural: 2, urban: 3 });
        const app = solveCategoryColors([use('group', ['Rural', 'Urban']), ...contextUses(session)], session);
        expect(app['group|']).toEqual({ rural: 2, urban: 3 });
        // A field with no drawn field to follow keeps its ranks for when it returns.
        expect(solveCategoryColors([use('region', ['North'])], { 'country|Country': { china: 4 } })['country|Country']).toEqual({ china: 4 });
    });

    it('extends into the palette\'s weaker colours when a chart needs more than the strong ones, never greys', () => {
        // Six strong colours, two greys and an orange close to the second.
        const palette = ['#2f5bea', '#f2a03d', '#18a87b', '#e0457b', '#7b5cd6', '#3cb7d8', '#1b1f3b', '#9aa5c4', '#c97c2b'];
        const { colors, strong } = identityColors(palette);
        expect(strong).toBe(6);
        expect(colors.map(item => item.color)).toEqual([...palette.slice(0, 6), '#c97c2b']);
        const areas = ['Applications', 'Computer Vision', 'Data-centric AI', 'Deep Learning', 'Optimization', 'Theory', 'Social Aspects'];
        const session = { ...empty() };
        const chart = colorUse(session, 'area', { semanticType: 'Category' }, areas, { palette })!;
        expect(chart).toMatchObject({ room: 6, wide: 7 });
        session.assignment = solveCategoryColors([chart]);
        const drawn = sessionValueColors(session, 'area', { semanticType: 'Category' }, areas, { palette }).colors!;
        expect(new Set(Object.values(drawn)).size).toBe(7);
        expect(Object.values(drawn)).not.toContain('#9aa5c4');
        // A chart showing some of them keeps their colours.
        const some = sessionValueColors(session, 'area', { semanticType: 'Category' }, ['Theory', 'Optimization'], { palette }).colors!;
        expect(some).toEqual({ Theory: drawn.Theory, Optimization: drawn.Optimization });
        // Values never drawn together share a strong colour before any takes a weaker one.
        const apart = solveCategoryColors(areas.map(area => use('area', [area], 'Category')).map(item => ({ ...item, room: 6, wide: 7 })));
        expect(Math.max(...Object.values(apart['area|Category']))).toBeLessThan(6);
    });

    it('never solves values drawn together to colours that look alike, so a value keeps its colour in every chart', () => {
        const session = canvas();
        const seven = ['Bangladesh', 'Brazil', 'Egypt', 'India', 'Indonesia', 'Kenya', 'Mexico'];
        const all = session.colors(session.add(seven));
        const deltaE = (a: string, b: string) => { const [x, y] = [d3.lab(a), d3.lab(b)]; return Math.hypot(x.l - y.l, x.a - y.a, x.b - y.b); };
        for (const a of seven) for (const b of seven) if (a < b) expect(deltaE(all[a], all[b])).toBeGreaterThanOrEqual(18);
        const pair = session.colors(session.add(['Mexico', 'Bangladesh']));
        expect(pair.Mexico).toBe(all.Mexico);
    });

    it('keeps the session\'s colours in a map or app where the session had to accept two that look alike', () => {
        const regions = ['Australia and New Zealand', 'Central and Southern Asia', 'Eastern and South-Eastern Asia', 'Europe and Northern America',
            'Latin America and the Caribbean', 'Northern Africa and Western Asia', 'Oceania', 'Sub-Saharan Africa'];
        const region = { semanticType: 'Region' };
        const session = empty();
        // Eight regions drawn together, more than Datawrapper has mutually distinct colours; three of them in another chart too.
        const charts = [regions, regions, ['Northern Africa and Western Asia', 'Oceania', 'Sub-Saharan Africa']];
        session.assignment = solveCategoryColors(charts.map(values => colorUse(session, 'region', region, values, ink)!));
        const mapUse = colorUse(session, 'region', { semanticType: 'Category' }, regions, ink)!;
        const reader = solveCategoryColors([mapUse, ...contextUses(session.assignment)], session.assignment);
        expect(Object.values(reader['region|Category'])).toEqual(Object.values(session.assignment['region|Region']));
    });

    it('draws a value in the same colour on a dark map as on the canvas, moving only a colour the land would hide', () => {
        const session = canvas();
        const eight = ['Bangladesh', 'Brazil', 'Egypt', 'India', 'Indonesia', 'Kenya', 'Mexico', 'Nigeria'];
        const chart = session.colors(session.add(eight));
        // Land close to one of the theme's colours (Datawrapper's dark teal).
        const land = '#1b5a70';
        const onMap = sessionValueColors(session.session, 'country', country, eight, { ...ink, ground: land }).colors!;
        const hidden = (color: string) => { const [x, y] = [d3.lab(color), d3.lab(land)]; return Math.hypot(x.l - y.l, x.a - y.a, x.b - y.b) < 20; };
        expect(eight.filter(value => hidden(chart[value]))).not.toHaveLength(0);
        for (const value of eight) {
            if (hidden(chart[value])) expect(hidden(onMap[value])).toBe(false);
            else expect(onMap[value]).toBe(chart[value]);
        }
    });

    it('recycles colours in a chart with more values than the theme has, so every value keeps one colour', () => {
        const session = canvas();
        const areas = ['Applications', 'Computer Vision', 'Data-centric AI', 'Deep Learning', 'General ML', 'Optimization',
            'Probabilistic', 'Reinforcement Learning', 'Social Aspects', 'Theory', 'Neuroscience', 'Robotics'];
        const focus = session.add(['Applications', 'Computer Vision', 'Deep Learning', 'Social Aspects'], 'area', null);
        const all = session.add(areas, 'area', null);
        const pool = identityColors(DATAWRAPPER).colors;
        const drawn = session.colors(all);
        expect(Object.keys(drawn)).toHaveLength(12);
        expect(new Set(Object.values(drawn)).size).toBe(pool.length);
        // The values in the smaller chart keep their colours, and no other value takes one of them.
        const kept = session.colors(focus);
        for (const [area, color] of Object.entries(kept)) {
            expect(drawn[area]).toBe(color);
            expect(Object.entries(drawn).filter(([, other]) => other === color)).toHaveLength(1);
        }
        // Past three rounds of colours the chart keeps its own palette.
        expect(session.colors(session.add(Array.from({ length: pool.length * 3 + 1 }, (_, index) => `r${index}`), 'region', null))).toEqual({});
    });

    it('explains each value\'s colour when asked', () => {
        const session = canvas();
        const size = identityColors(DATAWRAPPER).colors.length;
        const skipped = { values: {} } as CategoryTrace;
        sessionValueColors(session.session, 'region', undefined, Array.from({ length: size * 3 + 1 }, (_, index) => `r${index}`), ink, skipped);
        expect(skipped.skipped).toMatch(/more than 3 rounds of the theme's \d+ usable colours/);
        session.add(['v0', 'v1'], 'region', null);
        const trace = { values: {} } as CategoryTrace;
        // A chart not solved yet: its new value takes a free colour for now.
        sessionValueColors(session.session, 'region', undefined, ['v0', 'late', 'Other'], ink, trace);
        expect(trace.kind).toBe('field:region');
        expect(trace.values.v0.reason).toBe('kept');
        expect(trace.values.late.reason).toBe('provisional');
        expect(trace.values.Other.reason).toBe('role');
    });

    it('colours two-sided values by side, the same in every field and order, outside the identity solve', () => {
        const session = empty();
        const [first, second, third] = colorPool(DATAWRAPPER).map(item => item.color);
        const evicted = sessionValueColors(session, 'is_evicted', { semanticType: 'Boolean' }, [false, true], { palette: DATAWRAPPER });
        expect(evicted).toEqual({ colors: { false: second, true: first } });
        expect(sessionValueColors(session, 'is_included', undefined, ['True', 'False'], { palette: DATAWRAPPER }).colors).toEqual({ True: first, False: second });
        expect(sessionValueColors(session, 'answered', undefined, ['no', 'yes'], { palette: DATAWRAPPER }).colors).toEqual({ no: second, yes: first });
        // A sortOrder does not turn the rule off; codes count as a pair or in a Boolean field.
        expect(sessionValueColors(session, 'late', { semanticType: 'Boolean', sortOrder: ['0', '1'] }, ['1', '0'], { palette: DATAWRAPPER }).colors)
            .toEqual({ 1: first, 0: second });
        expect(sessionValueColors(session, 'flag', undefined, ['Y', 'N'], { palette: DATAWRAPPER }).colors).toEqual({ Y: first, N: second });
        expect(sessionValueColors(session, 'code', undefined, ['1', '0'], { palette: DATAWRAPPER })).toEqual({});
        expect(colorUse(session, 'grade', undefined, ['F'], ink)?.values).toEqual(['f']);
        // Missing answers take the colour for missing; true and false keep theirs, unregistered.
        const unknown = sessionValueColors(session, 'is_verified', { semanticType: 'Boolean' }, ['true', 'false', 'Unknown', 'N/A'], { palette: DATAWRAPPER });
        expect(unknown).toEqual({ colors: { true: first, false: second, Unknown: '#d0d0d0', 'N/A': '#d0d0d0' } });
        // A field's own pin wins and stays on that field: "true" pinned red on is_failed does not reach is_ok.
        // Datawrapper's second colour is red too, so false steps past it rather than read as the pinned true.
        const pinned = { ...empty(), pins: sessionPins([{ fields: { is_failed: { semanticType: 'Boolean', colors: { true: '#d62728' } } } }]) };
        expect(sessionValueColors(pinned, 'is_failed', { semanticType: 'Boolean' }, [true, false], { palette: DATAWRAPPER }).colors).toEqual({ true: '#d62728', false: third });
        expect(sessionValueColors(pinned, 'is_ok', { semanticType: 'Boolean' }, [true, false], { palette: DATAWRAPPER }).colors).toEqual({ true: first, false: second });
    });

    it('applies pinned colours across the session, the field\'s own first', () => {
        const pins = sessionPins([
            { fields: { party: { semanticType: 'Category', colors: { Democratic: '#1f5fbf', Republican: '#d62728' } } } },
            { fields: { winner: { semanticType: 'Category', authored: { colors: { Democratic: '#1f5fbf', Other: '#999999' } } } } },
            { fields: { answer: { colors: { Yes: '#2ca02c' } } }, },
            { fields: { vote: { colors: { Yes: '#d62728' } } } },
        ]);
        const session = { ...empty(), pins };
        // Same column name in another table: the kind's pins.
        expect(sessionValueColors(session, 'party', { semanticType: 'Category' }, ['Republican', 'Green'], { palette: DATAWRAPPER }).colors?.Republican).toBe('#d62728');
        // A value pinned one way everywhere follows it into other fields; a value pinned two ways does not.
        const other = sessionValueColors(session, 'candidate_party', undefined, ['Democratic', 'Yes', 'Green'], { palette: DATAWRAPPER }).colors!;
        expect(other.Democratic).toBe('#1f5fbf');
        expect(other.Yes).not.toBe('#2ca02c');
        expect(other.Yes).not.toBe('#d62728');
        // The field's own colours win, and other values keep clear of colours pinned for this kind anywhere in the session.
        const own = sessionValueColors(session, 'party', { colors: { Democratic: '#000080' } }, ['Democratic', 'Green'], { palette: ['#1f5fbf', '#18a1cd', '#fa8c00'] }).colors!;
        expect(own.Democratic).toBe('#000080');
        expect(own.Green).toBe('#18a1cd');
        const near = sessionValueColors(session, 'party', undefined, ['Democratic', 'Green'], { palette: ['#2060c0', '#fa8c00'] }).colors!;
        expect(near.Green).toBe('#fa8c00');
    });

    it('resolves role names in the chart\'s theme, and keeps them on their field', () => {
        const roles = { positive: '#2f6b9a', negative: '#c2352b', neutral: '#9e9e9e' };
        const pins = sessionPins([{ fields: { status: { semanticType: 'Category', colors: { Included: 'positive', Excluded: 'negative' } } } }]);
        const session = { ...empty(), pins };
        expect(sessionValueColors(session, 'status', { semanticType: 'Category' }, ['Excluded', 'Included'], { palette: DATAWRAPPER, roles }).colors)
            .toEqual({ Excluded: roles.negative, Included: roles.positive });
        // Another theme, other colours for the same meaning.
        expect(sessionValueColors(session, 'status', { semanticType: 'Category' }, ['Included'], { palette: DATAWRAPPER, roles: { ...roles, positive: '#107c10' } }).colors)
            .toEqual({ Included: '#107c10' });
        // A role names what the value means on its field; it does not follow "Included" into other fields.
        expect(pins.byValue.included).toBeUndefined();
        // A boolean side named by role.
        const evicted = sessionPins([{ fields: { is_evicted: { semanticType: 'Boolean', colors: { true: 'negative', false: 'neutral' } } } }]);
        expect(sessionValueColors({ ...empty(), pins: evicted }, 'is_evicted', { semanticType: 'Boolean' }, [true, false], { palette: DATAWRAPPER, roles }).colors)
            .toEqual({ true: roles.negative, false: roles.neutral });
    });

    it('takes role colours from a theme\'s status, else its diverging ramp, the end nearer red negative', () => {
        expect(themeRoles({ ink: { series: { status: { positive: '#2f6b9a', negative: '#c2352b', neutral: '#999999' } } } }))
            .toEqual({ positive: '#2f6b9a', negative: '#c2352b', neutral: '#999999' });
        const fromRamp = themeRoles({ ink: { series: { diverging: { stops: ['#c71e1d', '#e8e8e8', '#15607a'] } } } });
        expect(fromRamp.negative).toBe('#c71e1d');
        expect(fromRamp.positive).toBe('#15607a');
        // Ends that fade to near white take the more saturated points at 1/4 and 3/4.
        const faded = themeRoles({ ink: { series: { diverging: { stops: ['#f4f4f4', '#2166ac', '#f7f7f7', '#b2182b', '#f4f4f4'] } } } });
        expect(d3.hcl(faded.positive).c).toBeGreaterThan(30);
        expect(d3.hcl(faded.negative).c).toBeGreaterThan(30);
        expect(themeRoles(undefined)).toEqual({ positive: '#4c78a8', negative: '#e45756', neutral: '#9e9e9e' });
    });

    it('places ordered levels on one ramp by their full order, whichever levels a chart shows', () => {
        const session = empty();
        // A sort order alone only orders, as for a legend by count: the values keep distinct identity colours.
        const byCount = sessionValueColors(empty(), 'class', { semanticType: 'Category', sortOrder: ['Iron', 'H5', 'L6'] }, ['Iron', 'H5', 'L6'], ink).colors!;
        expect(Object.values(byCount)).toEqual(expect.arrayContaining(colorPool(DATAWRAPPER).slice(0, 3).map(item => item.color)));
        // A neutral catch-all ("Other" in grey) does not make the rest a scale either.
        const withOther = sessionValueColors(empty(), 'type', { semanticType: 'Category', sortOrder: ['Aid', 'Medic', 'Fire', 'Other'], colors: { Other: 'neutral' } },
            ['Aid', 'Medic', 'Fire', 'Other'], ink).colors!;
        expect(['Aid', 'Medic', 'Fire'].map(value => withOther[value])).toEqual(expect.arrayContaining(colorPool(DATAWRAPPER).slice(0, 3).map(item => item.color)));
        const grade = { semanticType: 'Range', sortOrder: ['below 60', '60-80', 'above 80'] };
        const all = sessionValueColors(session, 'grade', grade, ['above 80', 'below 60', '60-80'], { palette: DATAWRAPPER }).colors!;
        const some = sessionValueColors(session, 'grade', grade, ['above 80'], { palette: DATAWRAPPER }).colors!;
        expect(some['above 80']).toBe(all['above 80']);
        expect(new Set(Object.values(all)).size).toBe(3);
        // Darker along the order on a light surface, and no part of the identity solve.
        expect(d3.lab(all['below 60']).l).toBeGreaterThan(d3.lab(all['above 80']).l);
        expect(colorUse(session, 'grade', grade, ['below 60'], ink)).toBeUndefined();
    });

    it('turns ordered levels toward the ends their role names give', () => {
        const roles = { positive: '#2f6b9a', negative: '#c2352b', neutral: '#9e9e9e' };
        const risk = { semanticType: 'Category', sortOrder: ['Low', 'Medium', 'High'], colors: { Low: 'positive', High: 'negative' } };
        const colors = sessionValueColors(empty(), 'risk', risk, ['High', 'Medium', 'Low'], { palette: DATAWRAPPER, roles }).colors!;
        expect(colors).toMatchObject({ Low: roles.positive, High: roles.negative });
        expect(colors.Medium).toBe(roles.neutral);
        // One named end: the far end of the scale is the other.
        const income = { sortOrder: ['Low', 'Middle', 'High'], colors: { High: 'positive' } };
        const turned = sessionValueColors(empty(), 'income', income, ['Low', 'High'], { palette: DATAWRAPPER, roles }).colors!;
        expect(turned).toEqual({ Low: roles.negative, High: roles.positive });
        // Four bands: the middle two lean to their side, paler, never toward the grey that reads as missing.
        const bands = { sortOrder: ['Under 50%', '50–75%', '75–90%', '90%+'], colors: { 'Under 50%': 'negative', '90%+': 'positive' } };
        const banded = sessionValueColors(empty(), 'band', bands, bands.sortOrder, { palette: DATAWRAPPER, roles }).colors!;
        expect(d3.hcl(banded['50–75%']).c).toBeGreaterThanOrEqual(15);
        expect(d3.hcl(banded['75–90%']).c).toBeGreaterThanOrEqual(15);
        expect(Math.abs(d3.hcl(banded['50–75%']).h - d3.hcl(roles.negative).h)).toBeLessThan(15);
        expect(Math.abs(d3.hcl(banded['75–90%']).h - d3.hcl(roles.positive).h)).toBeLessThan(15);
    });

    it('leaves amounts, times and ranks to the chart, and gives role values their role colours', () => {
        const session = empty();
        expect(sessionValueColors(session, 'year', { semanticType: 'Year' }, ['2020', '2021'], { palette: DATAWRAPPER })).toEqual({});
        expect(sessionValueColors(session, 'code', undefined, ['1', '2', '3'], { palette: DATAWRAPPER })).toEqual({});
        const roles = sessionValueColors(session, 'country', country, ['China', 'Other', 'Unknown'], { palette: DATAWRAPPER, valueRoles: { other: '#999999', total: '#333333', missing: '#dddddd' } });
        // Role values take the theme's colours for their roles, never an identity colour.
        expect(roles.colors).toMatchObject({ Other: '#999999', Unknown: '#dddddd' });
        expect(colorUse(session, 'country', country, ['China', 'Other', 'Unknown'], ink)?.values).toEqual(['china']);
        expect(colorUse(session, 'area', undefined, ['Theory', 'Unspecified'], ink)?.values).toEqual(['theory']);
        // More values than strong colours: the chart's own palette serves better than a partial identity.
        expect(sessionValueColors(session, 'region', undefined, Array.from({ length: 31 }, (_, index) => `r${index}`), { palette: DATAWRAPPER })).toEqual({});
    });

    it('reaches charts through the colour encoding, unless the chart picks a scheme', () => {
        const session = empty();
        const fields = [{ id: 'f1', name: 'country' }, { id: 'f2', name: 'gdp' }];
        const rows = [{ country: 'China', gdp: 10 }, { country: 'Japan', gdp: 5 }];
        const result = chartCategoryColors(session, { x: { fieldID: 'f1' }, y: { fieldID: 'f2' }, color: { fieldID: 'f1' } }, fields, rows,
            { country: { semanticType: 'Country' } } as never, undefined);
        expect(Object.keys(result.colors!)).toEqual(['China', 'Japan']);
        expect(chartCategoryColors(session, { color: { fieldID: 'f1', scheme: 'set2' } }, fields, rows, undefined, undefined)).toEqual({});
        const spec = assembleVegaChart('Bar Chart', { x: { fieldID: 'f1' }, y: { fieldID: 'f2' }, color: { fieldID: 'f1' } } as never,
            fields as never, rows, {}, 300, 300, false, undefined, 1, undefined, undefined, undefined, undefined, undefined, undefined, result.colors);
        expect(spec[FLINT_INPUT].chart_spec.encodings.color.colors).toEqual(result.colors);
    });

    it('hands Vega a scheme name it knows, so a misspelled or unknown scheme cannot stop the chart drawing', () => {
        const fields = [{ id: 'w', name: 'week' }, { id: 's', name: 'season' }, { id: 'p', name: 'percent' }];
        const rows = [{ week: '40', season: '2019-20', percent: 2.1 }];
        const scheme = (name: string) => assembleVegaChart('Heatmap',
            { x: { fieldID: 'w' }, y: { fieldID: 's' }, color: { fieldID: 'p', scheme: name } } as never,
            fields as never, rows, {}, 300, 300, false)[FLINT_INPUT].chart_spec.encodings.color.scheme;
        expect(scheme('ylOrRd')).toBe('yelloworangered');
        expect(scheme('RdBu')).toBe('redblue');
        expect(scheme('viridis')).toBe('viridis');
        expect(scheme('notAScheme')).toBeUndefined();
    });

    it('reads levels as a scale when the chart says so: an ordinal channel or a named ramp, else distinct colours', () => {
        const session = empty();
        const fields = [{ id: 'q', name: 'quintile' }];
        const levels = ['Poorest', 'Second', 'Middle', 'Fourth', 'Richest'];
        const semantics = { quintile: { semanticType: 'Category', sortOrder: levels } } as never;
        const rows = ['Richest', 'Poorest', 'Middle'].map(quintile => ({ quintile }));
        const lightness = (colors: Record<string, string>) => ['Poorest', 'Middle', 'Richest'].map(level => d3.lab(colors[level]).l);
        const ordinal = chartCategoryColors(session, { color: { fieldID: 'q', dtype: 'ordinal' } }, fields, rows, semantics, undefined).colors!;
        const [a, b, c] = lightness(ordinal);
        expect(a > b && b > c).toBe(true);
        // A level keeps its place when others are absent.
        expect(chartCategoryColors(session, { color: { fieldID: 'q', dtype: 'ordinal' } }, fields, [{ quintile: 'Middle' }], semantics, undefined).colors!.Middle)
            .toBe(ordinal.Middle);
        // A named ramp places them along that ramp.
        const blues = chartCategoryColors(session, { color: { fieldID: 'q', scheme: 'blues' } }, fields, rows, semantics, undefined).colors!;
        expect(d3.hcl(blues.Middle).h).toBeGreaterThan(200);
        // Nominal: the sort order only orders.
        const nominal = chartCategoryColors(session, { color: { fieldID: 'q' } }, fields, rows, semantics, undefined).colors!;
        expect(chartColorUse(session, { color: { fieldID: 'q' } }, fields, rows, semantics, undefined)?.values).toHaveLength(3);
        expect(new Set(Object.values(nominal)).size).toBe(3);
        // A named categorical scheme colours plain values itself, but roles still apply.
        const status = { status: { semanticType: 'Category', colors: { Excluded: 'negative' } } } as never;
        const picked = chartCategoryColors(session, { color: { fieldID: 's', scheme: 'set2' } }, [{ id: 's', name: 'status' }],
            [{ status: 'Excluded' }, { status: 'Included' }], status, undefined).colors!;
        expect(Object.keys(picked)).toEqual(['Excluded']);
    });

    it('reaches maps through their categorical colour scale', async () => {
        const geoSets = { countries: await loadGeoSet('countries') };
        const rows = [{ c: 'France', bloc: 'EU' }, { c: 'Brazil', bloc: 'Mercosur' }];
        const map = parseMapSpec(JSON.stringify({ data: { d: { values: rows } },
            layers: [{ id: 'a', type: 'regions', data: 'd', key: 'c', color: { field: 'bloc', type: 'categorical' } }] })).spec!;
        const session = canvas();
        session.add(['Mercosur'], 'bloc', null);
        const chartColor = session.colors(session.add(['Mercosur', 'EU'], 'bloc', null));
        const layer = buildLayer(map, map.layers[0], { d: rows }, {}, geoSets, null, {
            categoryColors: (field, annotation, domain, palette, surface) => sessionValueColors(session.session, field, annotation, domain, { palette: DATAWRAPPER, surface }).colors,
        });
        expect(layer.color.color('Mercosur')).toBe(chartColor.Mercosur);
        expect(layer.color.color('EU')).toBe(chartColor.EU);
    });

    it('orders a map\'s categorical legend and colours by the field\'s sortOrder', async () => {
        const geoSets = { countries: await loadGeoSet('countries') };
        const rows = [{ c: 'France', band: '90%+' }, { c: 'Brazil', band: '50–75%' }, { c: 'Chad', band: 'Under 50%' }];
        const levels = ['Under 50%', '50–75%', '90%+'];
        const parsed = parseMapSpec(JSON.stringify({ data: { d: { values: rows } }, fields: { band: { semanticType: 'Range', sortOrder: levels } },
            layers: [{ id: 'a', type: 'regions', data: 'd', key: 'c', color: { field: 'band', type: 'categorical' } }] }));
        expect(parsed.errors).toEqual([]);
        const map = parsed.spec!;
        const layer = buildLayer(map, map.layers[0], { d: rows }, {}, geoSets, null, {
            categoryColors: (field, annotation, domain, palette, surface) => sessionValueColors(empty(), field, annotation, domain, { palette: DATAWRAPPER, surface }).colors,
        });
        expect(layer.color.categoryDomain).toEqual(levels);
        // The levels take places on one ramp, as in charts: lightness runs one way.
        const lightness = levels.map(level => d3.lab(layer.color.color(level)).l);
        expect(lightness[0] > lightness[1] && lightness[1] > lightness[2] || lightness[0] < lightness[1] && lightness[1] < lightness[2]).toBe(true);
        expect(parseMapSpec(JSON.stringify({ ...JSON.parse(JSON.stringify(map)), fields: { band: { sortOrder: '90%+' } } })).errors.join()).toMatch(/sortOrder/);
    });
});
