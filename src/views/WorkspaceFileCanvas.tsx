import React, { FC, Suspense, useEffect, useRef, useState } from 'react';
import { Alert, Box, Button, CircularProgress, Dialog, DialogActions, DialogContent, DialogContentText, DialogTitle, IconButton, ListItemIcon, ListItemText, Menu, MenuItem, TextField, ToggleButton, ToggleButtonGroup, Tooltip, Typography } from '@mui/material';
import WrapTextIcon from '@mui/icons-material/WrapText';
import RefreshIcon from '@mui/icons-material/Refresh';
import IosShareIcon from '@mui/icons-material/IosShare';
import MoreHorizIcon from '@mui/icons-material/MoreHoriz';
import EditOutlinedIcon from '@mui/icons-material/EditOutlined';
import TuneIcon from '@mui/icons-material/Tune';
import CodeIcon from '@mui/icons-material/Code';
import ArrowBackIcon from '@mui/icons-material/ArrowBack';
import { floatingPillSx, sunkSurface, weight } from '../app/tokens';
import { SourceLocation, onSourceLocation, quoteHighlightSx, showQuote, takeSourceLocation } from '../app/sourceLocation';
import { useDispatch, useSelector } from 'react-redux';
import { CompactMarkdown } from './InteractionEntryCard';
import { MarkdownEditor } from '../components/MarkdownEditor';
import { LoadingStatus } from '../components/FunComponents';
import { dfActions, type DataFormulatorState } from '../app/dfSlice';
import DownloadIcon from '@mui/icons-material/FileDownloadOutlined';
import ZoomInIcon from '@mui/icons-material/ZoomIn';
import ZoomOutIcon from '@mui/icons-material/ZoomOut';
import { useTranslation } from 'react-i18next';

import {
    downloadWorkspaceFile,
    isInvalidWorkspaceFileName,
    onWorkspaceFilesChanged,
    previewWorkspaceFile,
    previewUploadedWorkspaceFile,
    readWorkspaceTextFile,
    renameWorkspaceFile,
    saveWorkspaceTextFile,
    type WorkspaceFilePreview,
} from '../app/workspaceService';
import { iconVar, textVar } from '../app/layout';
import { FileTypeIcon } from '../icons';
import { setupFileKind } from '../app/setupFiles';
import { saveAppThumbnail, useThumbnailKey } from '../app/artifactThumbnails';
import captureScript from '../../node_modules/html-to-image/dist/html-to-image.js?raw';
import type { AppCapture } from './AppSandbox';
import { formatCellValue } from './ViewUtils';

const WorkspaceWorkbookPreview = React.lazy(() => import('./WorkspaceWorkbookPreview').then(module => ({
    default: module.WorkspaceWorkbookPreview,
})));

const WorkspacePdfPreview = React.lazy(() => import('./WorkspacePdfPreview').then(module => ({
    default: module.WorkspacePdfPreview,
})));

const HtmlAppPreview = React.lazy(() => import('./HtmlAppPreview'));
const ReactAppPreview = React.lazy(() => import('./ReactAppPreview'));
const MapPreview = React.lazy(() => import('../maps/MapPreview'));
const SetupFileView = React.lazy(() => import('./SetupFileView').then(module => ({ default: module.SetupFileView })));
const ShareDialog = React.lazy(() => import('../components/ShareDialog'));

const textDrafts = new Map<string, { content: string; savedContent: string; hash: string }>();

const warnUnsavedDrafts = (event: BeforeUnloadEvent) => {
    if (textDrafts.size > 0) { event.preventDefault(); event.returnValue = ''; }
};

/**
 * `floatingAppControls`: the host canvas floats its own close button at the top
 * right, so HTML apps can preview full-bleed with floating source/reload buttons.
 */
export const WorkspaceFileCanvas: FC<{ fileName: string; sourceFile?: File; floatingAppControls?: boolean;
    /** The host titles the file and owns its actions (a connection's table pane): show only the file, no title or ⋯ bar. */
    chromeless?: boolean }> = ({ fileName, sourceFile, floatingAppControls = false, chromeless = false }) => {
    const identity = useSelector((state: DataFormulatorState) => state.identity);
    const workspaceId = useSelector((state: DataFormulatorState) => state.activeWorkspace?.id);
    const draftKey = JSON.stringify([identity?.type, identity?.id, workspaceId, fileName]);
    return <WorkspaceFileContent key={`${draftKey}:${!!sourceFile}`} fileName={fileName} draftKey={draftKey} sourceFile={sourceFile}
        floatingAppControls={floatingAppControls} chromeless={chromeless} />;
};

/** Automatic repairs of an app the agent just wrote before its errors are left to the user. */
const MAX_APP_AUTO_FIXES = 2;

const WorkspaceFileContent: FC<{ fileName: string; draftKey: string; sourceFile?: File; floatingAppControls: boolean; chromeless: boolean }> = ({ fileName, draftKey, sourceFile, floatingAppControls, chromeless }) => {
    const { t } = useTranslation();
    const dispatch = useDispatch();
    const mounted = useRef(false);
    useEffect(() => {
        mounted.current = true;
        return () => { mounted.current = false; };
    }, []);
    const workspace = useSelector((state: DataFormulatorState) => state.activeWorkspace);
    const temporary = fileName.startsWith('scratch/');
    const readOnly = temporary || !!sourceFile || workspace?.readOnly;
    const [fileRevision, setFileRevision] = useState(0);
    useEffect(() => {
        if (!temporary || sourceFile) return;
        return onWorkspaceFilesChanged(() => setFileRevision(current => current + 1));
    }, [temporary, sourceFile]);
    const [textFile, setTextFile] = useState<{ content: string; savedContent: string; hash: string } | null>(null);
    // A new translation function (e.g. once i18n finishes loading) must not refetch the file.
    const tRef = useRef(t);
    tRef.current = t;
    // A file rewritten under the same name (an agent fix with `replaces`, or any in-place edit)
    // reaches the thread as a new content hash: reload it once per hash, unless it is our own save.
    const fileNode = useSelector((state: DataFormulatorState) => state.fileNodes.find(node => node.path === fileName));
    const storedHash = fileNode?.contentHash;
    const reloadedHash = useRef(storedHash);
    const loadedHash = useRef<string | undefined>(undefined);
    loadedHash.current = textFile?.hash;
    useEffect(() => {
        if (temporary || sourceFile || !storedHash || storedHash === reloadedHash.current) return;
        reloadedHash.current = storedHash;
        if (loadedHash.current !== storedHash) setFileRevision(current => current + 1);
    }, [storedHash, temporary, sourceFile]);
    const [mode, setMode] = useState('preview');
    const [lineWrap, setLineWrap] = useState(true);
    const [saving, setSaving] = useState(false);
    const [discardOpen, setDiscardOpen] = useState(false);
    const [renameOpen, setRenameOpen] = useState(false);
    const [moreAnchor, setMoreAnchor] = useState<HTMLElement | null>(null);
    const [shareOpen, setShareOpen] = useState(false);
    const [newName, setNewName] = useState(fileName);
    const [renaming, setRenaming] = useState(false);
    const [renameError, setRenameError] = useState('');
    const trimmedName = newName.trim();
    const invalidName = !trimmedName || isInvalidWorkspaceFileName(trimmedName);
    const [saveError, setSaveError] = useState('');
    const isMarkdown = /\.(md|markdown)$/i.test(fileName);
    const isHtml = /\.html?$/i.test(fileName);
    const isReactApp = /\.app\.jsx$/i.test(fileName);
    const isMap = /\.map\.json$/i.test(fileName);
    const isApp = isHtml || isReactApp || isMap;
    const thumbnailKey = useThumbnailKey(fileName, isApp && !temporary && !sourceFile && textFile?.content === textFile?.savedContent
        ? textFile?.hash : undefined);
    const capture: AppCapture | undefined = thumbnailKey && !isMap ? {
        script: captureScript, thumbnail: true,
        onImage: image => saveAppThumbnail(thumbnailKey, image),
        onError: error => console.warn('App thumbnail unavailable:', error),
    } : undefined;
    // A setup file (a connection, MCP servers, a workflow; design-docs/82) opens as its form, its source behind ⋯.
    const isSetup = !!setupFileKind(fileName) && !sourceFile;
    const [styleOpen, setStyleOpen] = useState(false);
    const hasPreview = isMarkdown || isApp || isSetup;
    const [appReloadKey, setAppReloadKey] = useState(0);
    const dirty = textFile !== null && textFile.content !== textFile.savedContent;
    // Only agent-editable workspace apps can be repaired with edit_file.
    const repairRequest = (errors: string[], hash: string) =>
        `The ${isMap ? 'map' : 'app'} files/${fileName} shows these errors:\n${errors.map(error => `- ${error}`).join('\n')}\n`
        + `Fix it in place with edit_file (path "files/${fileName}", expected_content_hash "${hash}", `
        + `replaces "files/${fileName}"), preferably with targeted replacements; `
        + (isMap ? 'keep it a valid map spec and do not create a copy.' : 'keep its df-app manifest and do not create a copy.');
    const askAgentToFix = !readOnly && textFile && !dirty ? (errors: string[]) => dispatch(dfActions.queueAnalystTask({
        text: repairRequest(errors, textFile.hash), images: [], attachments: [],
    })) : undefined;
    // An app the agent just wrote is repaired on its own if it fails when it opens, at most twice;
    // the request shows in the thread as a step (`auto`), and the failed app is not presented.
    const autoFixesUsed = useSelector((state: DataFormulatorState) => state.appAutoFixes?.[fileName]);
    const autoFix = !!askAgentToFix && autoFixesUsed !== undefined && autoFixesUsed < MAX_APP_AUTO_FIXES;
    const autoFixApp = (errors: string[]) => {
        if (!textFile) return;
        dispatch(dfActions.countAppAutoFix(fileName));
        dispatch(dfActions.queueAnalystTask({
            text: repairRequest(errors, textFile.hash), displayText: errors[0], images: [], attachments: [], auto: 'app-repair',
        }));
    };
    const releaseApp = () => dispatch(dfActions.releaseAgentApp(fileName));
    const agentBusy = useSelector((state: DataFormulatorState) => !!state.analystChatPending
        || state.draftNodes.some(draft => draft.derive?.status === 'running'));
    const [preview, setPreview] = useState<WorkspaceFilePreview | null>(null);
    const [pdfFile, setPdfFile] = useState<Blob | null>(null);
    const [workbookFile, setWorkbookFile] = useState<Blob | null>(null);
    const [imageUrl, setImageUrl] = useState('');
    const [pdfPageCount, setPdfPageCount] = useState(0);
    const [pdfPageNumber, setPdfPageNumber] = useState(1);
    const [pdfScale, setPdfScale] = useState(1);
    // Where a report's excerpt asked to open this file (a page, the quoted words).
    const [sourceLocation, setSourceLocation] = useState<(SourceLocation & { nonce: number }) | null>(null);
    const textScrollRef = useRef<HTMLDivElement>(null);
    const shownQuote = useRef<{ nonce: number; clear: (() => void) | null } | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const isPdf = /\.pdf$/i.test(fileName);
    const isCodeLike = /\.(csv|json|log|py|sql|tsv|xml|ya?ml)$/i.test(fileName);

    useEffect(() => {
        let cancelled = false;
        let objectUrl = '';
        setLoading(true);
        setPreview(null);
        setPdfFile(null);
        setWorkbookFile(null);
        setImageUrl('');
        setPdfPageCount(0);
        setPdfPageNumber(1);
        setPdfScale(1);
        setError(null);
        setTextFile(null);
        setSaveError('');
        const loadPreview = async () => {
            if (/\.(xlsx?|png|jpe?g|gif|webp|bmp|svg)$/i.test(fileName)) {
                const blob = sourceFile ?? await downloadWorkspaceFile(fileName);
                if (cancelled) return null;
                if (blob.size > 20 * 1024 * 1024) throw new Error('Preview is limited to 20 MB.');
                if (/\.xlsx?$/i.test(fileName)) {
                    setWorkbookFile(blob);
                } else {
                    objectUrl = URL.createObjectURL(blob);
                    setImageUrl(objectUrl);
                }
                return null;
            }
            if (sourceFile) {
                if (isPdf) return sourceFile;
                const result = await previewUploadedWorkspaceFile(sourceFile);
                if (result.kind === 'text' && /\.(md|markdown|csv|json|log|py|sql|tsv|txt|xml|ya?ml)$/i.test(fileName)) {
                    if (!cancelled) {
                        setTextFile({ content: result.content, savedContent: result.content, hash: '' });
                        setMode(isMarkdown ? 'preview' : 'edit');
                    }
                    return null;
                }
                return result;
            }
            if (/\.parquet$/i.test(fileName)) return previewWorkspaceFile(fileName);
            try {
                const file = await readWorkspaceTextFile(fileName);
                if (!cancelled) {
                    setTextFile(textDrafts.get(draftKey) || { content: file.content, savedContent: file.content, hash: file.content_hash });
                    setMode(hasPreview && file.content.length > 0 && !textDrafts.has(draftKey) ? 'preview' : 'edit');
                }
                return null;
            } catch {
                return isPdf ? downloadWorkspaceFile(fileName) : previewWorkspaceFile(fileName);
            }
        };
        loadPreview()
            .then(result => {
                if (cancelled) return;
                if (result instanceof Blob) setPdfFile(result);
                else setPreview(result);
            })
            .catch(() => {
                if (!cancelled) setError(tRef.current('dataThread.previewUnavailable', {
                    defaultValue: 'A quick preview is not available for this file type.',
                }));
            })
            .finally(() => { if (!cancelled) setLoading(false); });
        return () => {
            cancelled = true;
            if (objectUrl) URL.revokeObjectURL(objectUrl);
        };
    // Reload once the workspace is known: a read sent before then fails and shows only a raw preview.
    }, [fileName, isPdf, isMarkdown, hasPreview, draftKey, fileRevision, temporary, sourceFile, workspace?.id]);

    useEffect(() => {
        const take = () => {
            const location = takeSourceLocation(fileName);
            if (location) setSourceLocation({ ...location, nonce: Date.now() });
        };
        take();
        return onSourceLocation(name => { if (name === fileName) take(); });
    }, [fileName]);

    // Show the quoted words once per request (no state change, so the preview doesn't re-render).
    useEffect(() => {
        const quote = sourceLocation?.text;
        if (!sourceLocation || !quote || shownQuote.current?.nonce === sourceLocation.nonce
            || loading || (!textFile && !preview)) return;
        if (isMarkdown && textFile && mode !== 'preview') {
            setMode('preview');
            return;
        }
        const frame = requestAnimationFrame(() => {
            if (!textScrollRef.current) return;
            shownQuote.current?.clear?.();
            shownQuote.current = { nonce: sourceLocation.nonce, clear: showQuote(textScrollRef.current, quote) };
        });
        return () => cancelAnimationFrame(frame);
    }, [sourceLocation, loading, textFile, preview, mode, isMarkdown]);
    useEffect(() => () => shownQuote.current?.clear?.(), []);

    // Cards use the file node's version, including when the user saves a map style directly.
    const recordAppSave = (hash: string) => {
        if (!mounted.current || !isApp || !fileNode || hash === fileNode.contentHash) return;
        reloadedHash.current = hash;
        dispatch(dfActions.upsertFileNode({ ...fileNode, contentHash: hash }));
    };

    const save = async () => {
        if (!textFile || readOnly || saving || discardOpen || renameOpen || renaming) return;
        setSaving(true);
        setSaveError('');
        try {
            const saved = await saveWorkspaceTextFile(fileName, textFile.content, textFile.hash);
            if (textDrafts.get(draftKey) === textFile) textDrafts.delete(draftKey);
            if (textDrafts.size === 0) window.removeEventListener('beforeunload', warnUnsavedDrafts);
            setTextFile({ content: saved.content, savedContent: saved.content, hash: saved.content_hash });
            recordAppSave(saved.content_hash);
        } catch (reason) {
            setSaveError(reason instanceof Error ? reason.message : 'Could not save file');
        } finally {
            setSaving(false);
        }
    };

    const updateContent = (content: string) => {
        if (readOnly || !textFile) return;
        const draft = { ...textFile, content };
        setTextFile(draft);
        if (content === draft.savedContent) textDrafts.delete(draftKey);
        else textDrafts.set(draftKey, draft);
        if (textDrafts.size > 0) window.addEventListener('beforeunload', warnUnsavedDrafts);
        else window.removeEventListener('beforeunload', warnUnsavedDrafts);
    };

    // Style edits on a map save as they happen: no Save or Discard. Saves run one at a time, each with
    // the hash the last one returned; edits made meanwhile are saved right after.
    const latestFile = useRef(textFile);
    latestFile.current = textFile;
    const autoSaveTimer = useRef<number | undefined>(undefined);
    const autoSaving = useRef(false);
    const flushAutoSave = async () => {
        const file = latestFile.current;
        if (!file || file.content === file.savedContent || readOnly || temporary || sourceFile) return;
        if (autoSaving.current) { autoSaveTimer.current = window.setTimeout(() => void flushAutoSave(), 300); return; }
        autoSaving.current = true;
        try {
            const saved = await saveWorkspaceTextFile(fileName, file.content, file.hash);
            const current = latestFile.current ?? file;
            const next = { content: current.content, savedContent: saved.content, hash: saved.content_hash };
            if (mounted.current) setTextFile(next);
            recordAppSave(saved.content_hash);
            latestFile.current = next;
            if (next.content === next.savedContent) textDrafts.delete(draftKey); else textDrafts.set(draftKey, next);
            if (textDrafts.size === 0) window.removeEventListener('beforeunload', warnUnsavedDrafts);
            if (mounted.current) setSaveError('');
            if (next.content !== next.savedContent) autoSaveTimer.current = window.setTimeout(() => void flushAutoSave(), 300);
        } catch (reason) {
            if (mounted.current) setSaveError(reason instanceof Error ? reason.message : 'Could not save file');
        } finally {
            autoSaving.current = false;
        }
    };
    const updateAndSave = (content: string) => {
        updateContent(content);
        if (latestFile.current) latestFile.current = { ...latestFile.current, content };
        window.clearTimeout(autoSaveTimer.current);
        autoSaveTimer.current = window.setTimeout(() => void flushAutoSave(), 500);
    };
    useEffect(() => () => window.clearTimeout(autoSaveTimer.current), []);
    // The map view and setup forms save as they go; only their source editor has Save and Discard.
    const autoSaves = (isMap || isSetup) && mode === 'preview' && !temporary && !sourceFile;

    const discard = () => {
        if (!textFile || saving || renaming) return;
        setTextFile({ ...textFile, content: textFile.savedContent });
        textDrafts.delete(draftKey);
        if (textDrafts.size === 0) window.removeEventListener('beforeunload', warnUnsavedDrafts);
        setSaveError('');
        setDiscardOpen(false);
    };

    const rename = async () => {
        if (readOnly || invalidName || trimmedName === fileName || saving || renaming) return;
        setRenaming(true);
        setRenameError('');
        try {
            const renamed = await renameWorkspaceFile(fileName, trimmedName);
            const draft = textDrafts.get(draftKey);
            if (draft) {
                const renamedKey = JSON.stringify([...JSON.parse(draftKey).slice(0, -1), renamed.name]);
                textDrafts.set(renamedKey, draft);
                textDrafts.delete(draftKey);
            }
            dispatch(dfActions.renameFileNodes({ from: fileName, to: renamed.name }));
            if (mounted.current) {
                setRenameOpen(false);
                dispatch(dfActions.setFocused({ type: 'file', fileName: renamed.name }));
            }
        } catch (reason) {
            if (mounted.current) setRenameError(reason instanceof Error ? reason.message : 'Could not rename file');
        } finally {
            if (mounted.current) setRenaming(false);
        }
    };

    // One title rule: the file's display name (e.g. an app's title), with its filename as context.
    const displayName = useSelector((state: DataFormulatorState) => state.fileNodes.find(node => node.path === fileName)?.displayName);
    const baseName = temporary ? fileName.slice('scratch/'.length) : fileName;
    const headerTitle = displayName && displayName !== baseName ? displayName : baseName;
    const headerMeta = [headerTitle !== baseName ? baseName : '', temporary ? 'Temporary' : ''].filter(Boolean).join(' · ');

    const handleDownload = async () => {
        const blob = sourceFile ?? await downloadWorkspaceFile(fileName);
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = fileName;
        anchor.click();
        URL.revokeObjectURL(url);
    };

    return (
        <Box id={sourceFile ? undefined : 'vis-view-canvas'} onKeyDownCapture={event => {
            if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's' && textFile) {
                event.preventDefault();
                if (dirty) void save();
            }
        }} sx={{ position: 'relative', width: '100%', height: '100%', overflow: 'hidden', bgcolor: 'background.default', display: 'flex', flexDirection: 'column' }}>
            {/* The file's name at the top left, quiet, as in a code editor; a running app shows none. Its
                tools float at the top right, as on charts; rename and download sit behind ⋯. */}
            {!chromeless && !(textFile && isApp && mode === 'preview') && <Box data-file-title title={fileName} sx={{ position: 'absolute', top: 10, left: 20, right: 300,
                zIndex: 9, height: 30, display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0, pointerEvents: 'none' }}>
                <FileTypeIcon path={fileName} size={16} active activeColor="text.secondary" />
                <Typography component="span" sx={{ fontSize: '0.8125rem', fontWeight: weight(500), color: 'text.primary', flexShrink: 1, minWidth: 0,
                    overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{headerTitle}</Typography>
                {headerMeta && <Typography component="span" sx={{ fontSize: '0.75rem', color: 'text.secondary', flexShrink: 100, minWidth: 0,
                    overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontFamily: 'var(--df-font-mono)' }}>{headerMeta}</Typography>}
            </Box>}
            {/* Its text size (that of its Save and Discard buttons) is also what the ⋯ menu sizes itself from. */}
            {!chromeless && <Box data-file-actions sx={{ position: 'absolute', top: 10, right: 20, zIndex: 10, display: 'flex', alignItems: 'center', gap: 0.5,
                fontSize: '0.8125rem' }}>
                {dirty && !autoSaves && <Box component="span" role="status" aria-label="Unsaved changes" title="Unsaved changes"
                    sx={{ width: 7, height: 7, mr: 0.5, borderRadius: '50%', bgcolor: 'text.secondary' }} />}
                {textFile && dirty && !autoSaves && !temporary && !sourceFile && <>
                    <Button aria-label="Save file" size="small" variant="contained" disableElevation onClick={save} disabled={saving || renaming || workspace?.readOnly}
                        sx={{ position: 'relative', minWidth: 0, height: 30, px: 1.5, borderRadius: '15px', fontSize: '0.8125rem', textTransform: 'none' }}>
                        <Box component="span" sx={{ visibility: saving ? 'hidden' : 'visible' }}>Save</Box>
                        {saving && <CircularProgress size={14} sx={{ position: 'absolute', top: '50%', left: '50%', mt: '-7px', ml: '-7px' }} />}
                    </Button>
                    <Button aria-label="Discard changes" size="small" color="inherit" onClick={() => setDiscardOpen(true)} disabled={saving || renaming}
                        sx={{ ...floatingPillSx, minWidth: 0, height: 30, px: 1.5, borderRadius: '15px', fontSize: '0.8125rem', textTransform: 'none' }}>Discard</Button>
                </>}
                {/* Apps and maps open as apps; their source is behind ⋯, with a way back. */}
                {textFile && (isApp || isSetup) && mode === 'edit' && <Button size="small" color="inherit"
                    aria-label={t(isSetup ? 'setupFile.backToForm' : 'htmlApp.backToApp')}
                    startIcon={<ArrowBackIcon sx={{ fontSize: '16px !important' }} />} onClick={() => setMode('preview')}
                    sx={{ ...floatingPillSx, minWidth: 0, height: 30, px: 1.5, borderRadius: '15px', fontSize: '0.8125rem', textTransform: 'none' }}>
                    {t(isSetup ? 'setupFile.backToForm' : isMap ? 'htmlApp.backToMap' : 'htmlApp.backToApp')}
                </Button>}
                {textFile && hasPreview && !isApp && !isSetup && <ToggleButtonGroup exclusive value={mode} size="small" aria-label="File view"
                    onChange={(_, value) => { if (value) setMode(value); }}
                    // Same height and pill as the round buttons beside it; the selected half is an inset chip.
                    sx={{ ...floatingPillSx, boxSizing: 'border-box', height: 30, borderRadius: '15px', p: '3px', gap: '2px', alignItems: 'center',
                        '&:hover': { backgroundColor: 'background.paper' },
                        '& .MuiToggleButtonGroup-grouped': { m: 0, border: 0, borderRadius: '11px !important' },
                        '& .MuiToggleButton-root': { minHeight: 0, height: 22, px: 1.25, py: 0, fontSize: '0.75rem', textTransform: 'none',
                            lineHeight: '22px', color: 'text.secondary', '&:hover': { bgcolor: 'action.hover' } },
                        '& .MuiToggleButton-root.Mui-selected': { bgcolor: 'action.selected', color: 'text.primary',
                            '&:hover': { bgcolor: 'action.selected' } } }}>
                    <ToggleButton value="edit" aria-label={readOnly ? 'View source' : 'Edit source'}>{readOnly ? 'Source' : 'Edit'}</ToggleButton>
                    <ToggleButton value="preview" aria-label={isApp ? t('htmlApp.previewApp') : 'Preview Markdown'}>Preview</ToggleButton>
                </ToggleButtonGroup>}
                {textFile && isMap && mode === 'preview' && <Tooltip title={t('map.style', { defaultValue: 'Style' })}>
                    <IconButton size="small" aria-label={t('map.style', { defaultValue: 'Style' })} aria-pressed={styleOpen} onClick={() => setStyleOpen(value => !value)}
                        sx={{ ...floatingPillSx, ...(styleOpen ? { color: 'primary.main' } : {}) }}>
                        <TuneIcon sx={{ fontSize: iconVar.lg }} />
                    </IconButton>
                </Tooltip>}
                {textFile && (isApp || isMap) && mode === 'preview' && !temporary && <Tooltip title={t('share.button', { defaultValue: 'Share as an image' })}>
                    <IconButton size="small" aria-label={t('share.button', { defaultValue: 'Share as an image' })} onClick={() => setShareOpen(true)} sx={floatingPillSx}>
                        <IosShareIcon sx={{ fontSize: iconVar.lg }} />
                    </IconButton>
                </Tooltip>}
                {shareOpen && <Suspense fallback={null}><ShareDialog open={shareOpen} onClose={() => setShareOpen(false)} title={headerTitle}
                    target={{ path: `files/${fileName}`, kind: isMap ? 'map' : 'app', name: fileName }} /></Suspense>}
                {textFile && isApp && mode === 'preview' && <Tooltip title={t('htmlApp.reload')}>
                    <IconButton size="small" aria-label={t('htmlApp.reload')} onClick={() => setAppReloadKey(value => value + 1)} sx={floatingPillSx}>
                        <RefreshIcon sx={{ fontSize: iconVar.lg }} />
                    </IconButton>
                </Tooltip>}
                {textFile && (!hasPreview || mode === 'edit') && <Tooltip title="Wrap lines">
                    <IconButton size="small" aria-label="Wrap lines" aria-pressed={lineWrap} onClick={() => setLineWrap(value => !value)}
                        sx={{ ...floatingPillSx, ...(lineWrap ? { color: 'primary.main' } : {}) }}>
                        <WrapTextIcon sx={{ fontSize: iconVar.lg }} />
                    </IconButton>
                </Tooltip>}
                <Tooltip title={t('canvas.more', { defaultValue: 'More' })}>
                    <IconButton size="small" aria-label={t('canvas.more', { defaultValue: 'More' })} onClick={event => setMoreAnchor(event.currentTarget)} sx={floatingPillSx}>
                        <MoreHorizIcon sx={{ fontSize: iconVar.lg }} />
                    </IconButton>
                </Tooltip>
                <Menu anchorEl={moreAnchor} open={!!moreAnchor} onClose={() => setMoreAnchor(null)}
                    anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }} transformOrigin={{ vertical: 'top', horizontal: 'right' }}>
                    {!temporary && !sourceFile && <MenuItem disabled={workspace?.readOnly || saving || renaming}
                        onClick={() => { setMoreAnchor(null); setNewName(fileName); setRenameError(''); setRenameOpen(true); }}>
                        <ListItemIcon><EditOutlinedIcon /></ListItemIcon>
                        <ListItemText>{t('canvas.rename', { defaultValue: 'Rename' })}</ListItemText>
                    </MenuItem>}
                    {textFile && (isApp || isSetup) && mode === 'preview' && <MenuItem onClick={() => { setMoreAnchor(null); setMode('edit'); }}>
                        <ListItemIcon><CodeIcon /></ListItemIcon>
                        <ListItemText>{t('htmlApp.viewSource')}</ListItemText>
                    </MenuItem>}
                    <MenuItem onClick={() => { setMoreAnchor(null); void handleDownload(); }}>
                        <ListItemIcon><DownloadIcon /></ListItemIcon>
                        <ListItemText>{t('dataThread.downloadFile', { defaultValue: 'Download file' })}</ListItemText>
                    </MenuItem>
                </Menu>
            </Box>}
            {isPdf && !textFile && <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 0.5, flexShrink: 0,
                py: 0.25, borderBottom: '1px solid', borderColor: 'divider' }}>
                <Typography sx={{ minWidth: 72, textAlign: 'center', fontSize: textVar.sm, color: 'text.secondary' }}>
                    {pdfPageCount ? `${pdfPageNumber} / ${pdfPageCount}` : '—'}
                </Typography>
                <Box sx={{ width: '1px', height: 18, flexShrink: 0, bgcolor: 'divider', mx: 0.5 }} />
                <Tooltip title="Zoom out">
                    <span>
                        <IconButton size="small" disabled={pdfScale <= 0.75} onClick={() => setPdfScale(value => Math.max(0.75, value - 0.25))}>
                            <ZoomOutIcon sx={{ fontSize: iconVar.md }} />
                        </IconButton>
                    </span>
                </Tooltip>
                <Typography sx={{ minWidth: 40, textAlign: 'center', fontSize: textVar.xs, color: 'text.secondary' }}>
                    {Math.round(pdfScale * 100)}%
                </Typography>
                <Tooltip title="Zoom in">
                    <span>
                        <IconButton size="small" disabled={pdfScale >= 2} onClick={() => setPdfScale(value => Math.min(2, value + 0.25))}>
                            <ZoomInIcon sx={{ fontSize: iconVar.md }} />
                        </IconButton>
                    </span>
                </Tooltip>
            </Box>}
            <Dialog open={renameOpen} onClose={() => { if (!renaming) setRenameOpen(false); }} maxWidth="xs" fullWidth aria-labelledby="rename-file-title">
                <DialogTitle id="rename-file-title">Rename file</DialogTitle>
                <DialogContent>
                    {renameError && <Alert severity="error" sx={{ mb: 1 }}>{renameError}</Alert>}
                    <TextField autoFocus autoComplete="off" fullWidth size="small" label="Filename" value={newName} disabled={renaming}
                        slotProps={{ htmlInput: { spellCheck: false, autoCapitalize: 'none', autoCorrect: 'off' } }}
                        sx={{ mt: 1 }} onChange={event => { setNewName(event.target.value); setRenameError(''); }}
                        onFocus={event => { const dot = fileName.lastIndexOf('.'); event.target.setSelectionRange(0, dot > 0 ? dot : fileName.length); }}
                        onKeyDown={event => {
                            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                            if (event.key === 'Enter') { event.preventDefault(); void rename(); }
                        }} />
                </DialogContent>
                <DialogActions>
                    <Button disabled={renaming} onClick={() => setRenameOpen(false)}>Cancel</Button>
                    <Button variant="contained" disabled={renaming || invalidName || trimmedName === fileName || workspace?.readOnly} onClick={rename}>{renaming ? 'Renaming...' : 'Rename'}</Button>
                </DialogActions>
            </Dialog>
            <Dialog open={discardOpen} onClose={() => setDiscardOpen(false)} maxWidth="xs" fullWidth aria-labelledby="discard-file-title">
                <DialogTitle id="discard-file-title">Discard changes?</DialogTitle>
                <DialogContent>
                    <DialogContentText sx={{ overflowWrap: 'anywhere' }}>Restore {fileName} to its last saved contents? Unsaved changes will be discarded.</DialogContentText>
                </DialogContent>
                <DialogActions>
                    <Button autoFocus onClick={() => setDiscardOpen(false)}>Cancel</Button>
                    <Button color="error" onClick={discard} disabled={saving}>Discard changes</Button>
                </DialogActions>
            </Dialog>
            {saveError && <Alert severity="error">{saveError}</Alert>}
            <Box sx={{ flex: 1, minHeight: 0, overflow: 'hidden', bgcolor: sunkSurface,
                // Room for the floating tools, except an app preview, which they float over.
                pt: chromeless || (textFile && isApp && mode === 'preview') ? 0 : 6, boxSizing: 'border-box' }}>
                {!loading && workbookFile && <Suspense fallback={<LoadingStatus label={t('dataThread.loadingFilePreview', { defaultValue: 'Loading file preview...' })} sx={{ height: '100%', p: 2 }} />}>
                    <WorkspaceWorkbookPreview file={workbookFile} fileName={fileName} errorLabel={t('dataThread.previewUnavailable', {
                        defaultValue: 'A quick preview is not available for this file type.',
                    })} />
                </Suspense>}
                {!loading && imageUrl && <Box component="img" src={imageUrl} alt={fileName}
                    sx={{ display: 'block', maxWidth: '100%', maxHeight: '100%', mx: 'auto', objectFit: 'contain' }} />}
                {!loading && textFile && (isApp && mode === 'preview'
                    ? <Suspense fallback={<LoadingStatus label={t('dataThread.loadingFilePreview', { defaultValue: 'Loading file preview...' })} sx={{ height: '100%', p: 2 }} />}>
                        {isMap
                            ? <MapPreview source={textFile.content} reloadKey={appReloadKey} viewKey={draftKey} thumbnailKey={thumbnailKey} styleOpen={styleOpen} onStyleClose={() => setStyleOpen(false)}
                                onSourceChange={readOnly || saving || renaming ? undefined : temporary || sourceFile ? updateContent : updateAndSave} onAskFix={askAgentToFix} />
                            : isReactApp
                            ? <ReactAppPreview source={textFile.content} title={fileName} reloadKey={appReloadKey} capture={capture}
                                onAskFix={autoFix ? autoFixApp : askAgentToFix} autoFix={autoFix} onHealthy={releaseApp} fixPending={agentBusy} />
                            : <HtmlAppPreview html={textFile.content} title={fileName} reloadKey={appReloadKey} capture={capture}
                                onAskFix={autoFix ? autoFixApp : askAgentToFix} autoFix={autoFix} onHealthy={releaseApp} fixPending={agentBusy} />}
                    </Suspense>
                    : isSetup && mode === 'preview'
                    ? <Suspense fallback={<LoadingStatus label={t('dataThread.loadingFilePreview', { defaultValue: 'Loading file preview...' })} sx={{ height: '100%', p: 2 }} />}>
                        <SetupFileView fileName={fileName} content={textFile.content} contentHash={textFile.hash}
                            onChange={readOnly || saving || renaming ? undefined : updateAndSave} />
                    </Suspense>
                    : isMarkdown && mode === 'preview'
                    ? <Box ref={textScrollRef} sx={{ height: '100%', overflow: 'auto', px: 3, py: 2, boxSizing: 'border-box', fontSize: textVar.md, overflowWrap: 'anywhere', '& img': { maxWidth: '100%' }, '& pre': { overflow: 'auto' }, ...quoteHighlightSx }}>
                        <CompactMarkdown content={textFile.content} color="text.primary" variant="document" />
                    </Box>
                    : <MarkdownEditor showToolbar={false} lineWrap={lineWrap} fileName={fileName} value={textFile.content} readOnly={readOnly || saving || renaming} onChange={updateContent} />)}
                {loading && <LoadingStatus label={t('dataThread.loadingFilePreview', { defaultValue: 'Loading file preview...' })} sx={{ height: '100%', p: 2 }} />}
                {!loading && error && (
                    <Box sx={{ height: '100%', display: 'grid', placeItems: 'center', px: 3, textAlign: 'center' }}>
                        <Box>
                            <Typography sx={{ fontSize: textVar.md, color: 'text.secondary', mb: 1.5 }}>{error}</Typography>
                            <Button startIcon={<DownloadIcon />} onClick={handleDownload} sx={{ textTransform: 'none' }}>
                                {t('dataThread.downloadFile', { defaultValue: 'Download file' })}
                            </Button>
                        </Box>
                    </Box>
                )}
                {!loading && preview && (
                    <Box ref={textScrollRef} sx={{ height: '100%', overflow: 'auto', p: 2.5, boxSizing: 'border-box', ...quoteHighlightSx }}>
                        {preview.kind === 'table' ? <TablePreview fileName={fileName} preview={preview} /> : <Typography component="pre" sx={{
                            width: '100%', maxWidth: 960, mx: 'auto', my: 0,
                            whiteSpace: 'pre-wrap', overflowWrap: 'anywhere',
                            fontFamily: isCodeLike ? 'var(--df-font-mono)' : 'inherit',
                            fontSize: textVar.md, lineHeight: 1.65,
                            userSelect: 'text',
                        }}>
                            {preview.content || t('dataThread.emptyFile', { defaultValue: 'This file is empty.' })}
                        </Typography>}
                        {preview.truncated && (
                            <Typography sx={{ mt: 2, fontSize: textVar.xs, color: 'text.secondary' }}>
                                {t('dataThread.previewTruncated', { defaultValue: 'Preview truncated. Download the file to view the complete content.' })}
                            </Typography>
                        )}
                    </Box>
                )}
                {!loading && pdfFile && (
                    <Suspense fallback={<LoadingStatus label={t('dataThread.loadingFilePreview', { defaultValue: 'Loading file preview...' })} sx={{ height: '100%', p: 2 }} />}>
                        <WorkspacePdfPreview
                            file={pdfFile}
                            pageCount={pdfPageCount}
                            scale={pdfScale}
                            onPageCountChange={setPdfPageCount}
                            onVisiblePageChange={setPdfPageNumber}
                            goTo={sourceLocation?.page ? { page: sourceLocation.page, nonce: sourceLocation.nonce } : undefined}
                            errorLabel={t('dataThread.previewUnavailable', {
                                defaultValue: 'A quick preview is not available for this file type.',
                            })}
                        />
                    </Suspense>
                )}
            </Box>
        </Box>
    );
};
const formatCell = (value: unknown): string => {
    if (value == null) return '';
    if (typeof value === 'number') return formatCellValue(value);
    return typeof value === 'object' ? JSON.stringify(value) : String(value);
};

/** A tabular file's first rows, compact like the data grid: one line per cell, numbers right-aligned. */
export const TablePreview: FC<{ fileName: string; preview: WorkspaceFilePreview }> = ({ fileName, preview }) => {
    const { t } = useTranslation();
    const columns = preview.columns || [];
    const rows = preview.rows || [];
    const numeric = new Set(columns.filter(column => rows.some(row => row[column] != null)
        && rows.every(row => row[column] == null || typeof row[column] === 'number')));
    const total = preview.row_count ?? rows.length;
    const cellSx = { px: 1.25, py: '5px', maxWidth: 240, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        borderBottom: '1px solid', borderColor: 'divider', textAlign: 'left' } as const;
    return <Box sx={{ height: '100%', display: 'flex', flexDirection: 'column', minHeight: 0 }}>
        <Typography sx={{ mb: 1, fontSize: textVar.xs, color: 'text.secondary', flexShrink: 0 }}>
            {t('dataThread.tablePreviewSummary', { defaultValue: '{{rows}} rows · {{columns}} columns', rows: total.toLocaleString(), columns: columns.length })}
            {rows.length < total && ` · ${t('dataThread.tablePreviewShowing', { defaultValue: 'showing the first {{count}}', count: rows.length })}`}
        </Typography>
        <Box sx={{ flex: 1, minHeight: 0, overflow: 'auto', border: '1px solid', borderColor: 'divider', borderRadius: 1.5, bgcolor: 'background.paper' }}>
            <Box component="table" aria-label={fileName} sx={{ borderCollapse: 'separate', borderSpacing: 0, minWidth: '100%',
                fontSize: textVar.sm, lineHeight: 1.5, '& tbody tr:hover td': { bgcolor: 'action.hover' } }}>
                <thead><tr>{columns.map(column => <Box component="th" key={column} title={column} sx={{ ...cellSx,
                    position: 'sticky', top: 0, zIndex: 1, bgcolor: 'grey.50', fontSize: textVar.xs, fontWeight: weight(600),
                    color: 'text.secondary', textAlign: numeric.has(column) ? 'right' : 'left' }}>{column}</Box>)}</tr></thead>
                <tbody>{rows.map((row, index) => <tr key={index}>{columns.map(column => {
                    const text = formatCell(row[column]);
                    return <Box component="td" key={column} title={text} sx={{ ...cellSx, color: 'text.primary',
                        ...(numeric.has(column) ? { textAlign: 'right', fontVariantNumeric: 'tabular-nums' } : {}) }}>{text}</Box>;
                })}</tr>)}</tbody>
            </Box>
        </Box>
    </Box>;
};
