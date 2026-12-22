// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { useSyncExternalStore } from 'react';
import { useSelector } from 'react-redux';
import type { DataFormulatorState } from './dfSlice';

// Pictures stay in this tab, outside saved sessions and Redux. Keep only small, versioned previews.
const pictures = new Map<string, string>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
};

export function useThumbnailKey(path: string, version?: string) {
    return useSelector((state: DataFormulatorState) => version && state.activeWorkspace
        ? JSON.stringify([state.identity?.type, state.identity?.id, state.activeWorkspace.id, path, version])
        : undefined);
}

export function useArtifactThumbnail(path: string, version: string) {
    const key = useThumbnailKey(path, version);
    const read = () => key && pictures.get(key);
    return useSyncExternalStore(subscribe, read, read);
}

export function saveThumbnail(key: string, source: HTMLImageElement | HTMLCanvasElement, viewportHeight = source.height) {
    const height = Math.min(source.height, viewportHeight);
    if (!source.width || !height) throw new Error('Empty artifact preview');
    const scale = Math.min(320 / source.width, 200 / height, 1);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(source.width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Cannot draw artifact preview');
    context.drawImage(source, 0, 0, source.width, height, 0, 0, canvas.width, canvas.height);
    const url = canvas.toDataURL('image/png');
    pictures.delete(key);
    pictures.set(key, url);
    if (pictures.size > 64) pictures.delete(pictures.keys().next().value!);
    listeners.forEach(listener => listener());
}

export async function saveAppThumbnail(key: string, url: string, viewportHeight?: number) {
    try {
        const image = new Image();
        image.src = url;
        await image.decode();
        saveThumbnail(key, image, viewportHeight);
    } catch (error) {
        console.warn('Could not create app thumbnail', error);
    }
}
