// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { useEffect, useState } from 'react';

/** GitHub star counts, fetched once per repo per page load (the public API allows 60 requests an hour). */
const starCounts = new Map<string, Promise<number | null>>();

const fetchStars = (repo: string) => {
    if (!starCounts.has(repo)) {
        starCounts.set(repo, fetch(`https://api.github.com/repos/${repo}`)
            .then(res => res.ok ? res.json() : null)
            .then(data => typeof data?.stargazers_count === 'number' ? data.stargazers_count : null, () => null));
    }
    return starCounts.get(repo)!;
};

/** A repo's star count; null until (or unless) GitHub answers. */
export const useStarCount = (repo: string) => {
    const [stars, setStars] = useState<number | null>(null);
    useEffect(() => {
        let live = true;
        fetchStars(repo).then(count => { if (live) setStars(count); });
        return () => { live = false; };
    }, [repo]);
    return stars;
};

/** 950 → "950", 1234 → "1.2k", 15300 → "15k". */
export const formatStars = (n: number) => n < 1000 ? `${n}` : `${(n / 1000).toFixed(n < 10000 ? 1 : 0).replace(/\.0$/, '')}k`;
