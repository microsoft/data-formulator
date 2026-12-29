import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { configureStore } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelSelectionButton, parseAzureTargetUri } from '../../../../src/views/ModelSelectionDialog';
import { dataFormulatorReducer, dfActions, dfSelectors, fetchGlobalModelList, ModelConfig } from '../../../../src/app/dfSlice';
import { apiRequest, ApiRequestError } from '../../../../src/app/apiClient';
import modelStrings from '../../../../src/i18n/locales/en/model.json';
import commonStrings from '../../../../src/i18n/locales/en/common.json';

const uiLanguage = vi.hoisted(() => ({ value: 'en' }));
vi.mock('react-i18next', async importOriginal => ({
    ...await importOriginal<object>(),
    useTranslation: () => ({
        t: (key: string) => key.startsWith('model.')
            ? modelStrings.model[key.slice(6) as keyof typeof modelStrings.model] || key
            : key === 'app.copy' ? commonStrings.app.copy : key,
        i18n: { language: uiLanguage.value },
    }),
}));

vi.mock('../../../../src/app/apiClient', async importOriginal => ({
    ...await importOriginal<object>(),
    apiRequest: vi.fn(),
}));

vi.mock('../../../../src/views/LogViewerDialog', () => ({ LogViewerDialog: () => null }));

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    window.history.replaceState({}, '', '/');
});

describe('Model connection form', () => {
    beforeEach(() => {
        vi.spyOn(window, 'focus').mockImplementation(() => undefined);
        vi.mocked(apiRequest).mockReset();
        vi.mocked(apiRequest).mockImplementation(async url => ({
            data: url === '/api/local/azure-status'
                ? { installed: true, signed_in: true, account: { user: 'test-account' } }
                : url === '/api/model-endpoints/azure/subscriptions' ? { subscriptions: [], default_subscription: '' } : [],
        }) as any);
    });

    const openForm = (model?: ModelConfig, managed = false, local = true) => {
        const initial = dataFormulatorReducer(undefined, { type: 'test/init' });
        const store = configureStore({
            reducer: dataFormulatorReducer,
            preloadedState: { ...initial, models: model && !model.is_global ? [model] : [],
                globalModels: model?.is_global ? [model] : [], selectedModelId: model?.id,
                serverConfig: { ...initial.serverConfig, IS_LOCAL_MODE: local, DISABLE_CUSTOM_MODELS: managed } },
        });
        render(<Provider store={store}><ModelSelectionButton /></Provider>);
        fireEvent.click(screen.getByRole('button', { name: 'Select a model' }));
        return store;
    };

    it('limits managed deployments to server models without custom-model actions', () => {
        const store = openForm({ id: 'global-openai-managed', endpoint: 'openai', model: 'managed-model', is_global: true }, true);
        expect(screen.getByRole('heading', { name: 'managed-model' })).toBeTruthy();
        expect(screen.queryByRole('button', { name: modelStrings.model.addModel })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
        expect(screen.queryByRole('button', { name: modelStrings.model.copyDetails })).toBeNull();
        expect(screen.queryByRole('button', { name: /Save/ })).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: modelStrings.model.useModel }));
        expect(store.getState().selectedModelId).toBe('global-openai-managed');
    });

    it('hides a persisted custom model and does not offer an add form in managed mode', () => {
        const store = openForm({ id: 'custom', endpoint: 'openai', model: 'private-model', api_key: 'test-key' }, true);
        expect(dfSelectors.getAllModels(store.getState())).toEqual([]);
        expect(dfSelectors.getActiveModel(store.getState())).toBeUndefined();
        expect(screen.queryByText('private-model')).toBeNull();
        expect(screen.queryByRole('button', { name: modelStrings.model.addModel })).toBeNull();
        expect(screen.queryByRole('radiogroup', { name: 'Provider' })).toBeNull();
        expect(screen.queryByRole('button', { name: /Save/ })).toBeNull();
        act(() => store.dispatch(dfActions.setServerConfig({ ...store.getState().serverConfig, DISABLE_CUSTOM_MODELS: false })));
        expect(dfSelectors.getActiveModel(store.getState())?.id).toBe('custom');
        expect(screen.getByRole('button', { name: modelStrings.model.addModel })).toBeTruthy();
    });

    // Key-based providers offer their listed models in a search box; Azure keeps a plain text box.
    const modelField = () => screen.queryByRole('combobox', { name: /^Model/ }) ?? screen.getByRole('textbox', { name: /^Model/ });
    const SIGN_IN = /^Sign in with your account/;
    const API_KEY = /^Use an API key/;
    const chooseProvider = async (label: string) => {
        const group = ['OpenRouter', 'GitHub Copilot', 'ChatGPT'].includes(label) ? SIGN_IN : API_KEY;
        // In the other group's form, step back to the cards first.
        const back = screen.queryByRole('button', { name: 'Back' });
        const current = screen.queryByText(/^\/ (Sign in with your account|Use an API key)$/)?.textContent?.slice(2) ?? '';
        if (back && !group.test(current)) fireEvent.click(back);
        const card = screen.queryByRole('radio', { name: group });
        if (card) fireEvent.click(card);
        fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Provider' }));
        fireEvent.click(await screen.findByRole('option', { name: label === 'Ollama' ? 'Ollama (local)' : label }));
    };

    it('stages installation models without saving personal state or using account login', async () => {
        const initial = dataFormulatorReducer(undefined, { type: 'test/init' });
        const store = configureStore({ reducer: dataFormulatorReducer, preloadedState: initial });
        const stage = vi.fn().mockResolvedValue(undefined);
        render(<Provider store={store}><ModelSelectionButton onStageConnection={stage} /></Provider>);
        expect(screen.queryByRole('radio', { name: SIGN_IN })).toBeNull();
        fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Provider' }));
        expect(screen.queryByRole('option', { name: 'ChatGPT' })).toBeNull();
        fireEvent.click(await screen.findByRole('option', { name: 'OpenAI' }));
        fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'private-key' } });
        fireEvent.change(modelField(), { target: { value: 'test-model' } });
        fireEvent.click(screen.getByRole('button', { name: 'Test and save' }));
        await waitFor(() => expect(stage).toHaveBeenCalledWith(expect.objectContaining({ endpoint: 'openai', model: 'test-model', api_key: 'private-key' })));
        expect(stage.mock.calls[0][0]).not.toHaveProperty('small_model');
        expect(store.getState().models).toEqual(initial.models);
        // Only the read-only model listing may POST; nothing is saved.
        expect(vi.mocked(apiRequest).mock.calls.some(([url, options]) => options?.method === 'POST'
            && url !== '/api/model-endpoints/list-models')).toBe(false);
    });

    it('prefills an installation model and tests edits with the stored credential', async () => {
        const initial = dataFormulatorReducer(undefined, { type: 'test/init' });
        const store = configureStore({ reducer: dataFormulatorReducer, preloadedState: initial });
        const stage = vi.fn().mockResolvedValue(undefined);
        render(<Provider store={store}><ModelSelectionButton initialDefinition={{ endpoint: 'openai', model: 'existing-model', auth_mode: 'key' }}
            hasStoredCredentials onStageConnection={stage} /></Provider>);
        expect((modelField() as HTMLInputElement).value).toBe('existing-model');
        expect((screen.getByLabelText('API Key') as HTMLInputElement).value).toBe('');
        fireEvent.change(modelField(), { target: { value: 'updated-model' } });
        fireEvent.click(screen.getByRole('button', { name: 'Test and save' }));
        await waitFor(() => expect(stage).toHaveBeenCalledWith(expect.objectContaining({ endpoint: 'openai', model: 'updated-model', api_key: '' })));
        expect(store.getState().models).toEqual(initial.models);
    });

    it.each(['azure_identity', 'managed_identity'])('stages Azure %s separately from API keys', async authMode => {
        const initial = dataFormulatorReducer(undefined, { type: 'test/init' });
        const store = configureStore({ reducer: dataFormulatorReducer, preloadedState: initial });
        const stage = vi.fn().mockResolvedValue(undefined);
        render(<Provider store={store}><ModelSelectionButton initialDefinition={{ endpoint: 'azure', model: 'deployment',
            api_base: 'https://example.openai.azure.com', auth_mode: 'key' }} hasStoredCredentials onStageConnection={stage} /></Provider>);
        fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'old-key' } });
        fireEvent.click(screen.getByRole('button', { name: authMode === 'azure_identity' ? 'Microsoft Entra ID' : 'Managed identity' }));
        if (authMode === 'managed_identity') {
            fireEvent.change(screen.getByLabelText('Managed identity client ID (optional)'), { target: { value: 'identity-client' } });
        } else {
            expect(screen.queryByLabelText('Managed identity client ID (optional)')).toBeNull();
        }
        fireEvent.click(screen.getByRole('button', { name: 'Test and save' }));
        await waitFor(() => expect(stage).toHaveBeenCalledWith(expect.objectContaining({
            endpoint: 'azure', auth_mode: authMode, api_key: '',
            managed_identity_client_id: authMode === 'managed_identity' ? 'identity-client' : '',
        })));
    });

    it('preserves saved managed identity mode and its client ID', () => {
        const store = configureStore({ reducer: dataFormulatorReducer });
        render(<Provider store={store}><ModelSelectionButton initialDefinition={{ endpoint: 'azure', model: 'deployment',
            auth_mode: 'managed_identity', managed_identity_client_id: 'saved-identity' }} onStageConnection={vi.fn()} /></Provider>);
        expect(screen.getByRole('button', { name: 'Managed identity' })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByLabelText('Managed identity client ID (optional)')).toHaveValue('saved-identity');
    });

    const mockOpenRouter = (connected = false, complete = true) => {
        const base = '/api/model-endpoints/connections/openrouter';
        let activeFlow = false;
        vi.mocked(apiRequest).mockImplementation(async (url) => {
            if (url === `${base}/start`) {
                activeFlow = true;
                return { data: { flow_id: 'test-flow', authorization_url: 'https://openrouter.ai/auth?test-flow', expires_in: 600 } };
            }
            if (url === base) {
                if (activeFlow && complete) connected = true;
                return { data: { id: 'openrouter', connected, flow: activeFlow
                    ? { id: 'test-flow', status: complete ? 'connected' : 'pending' } : null } };
            }
            if (url === `${base}/cancel`) activeFlow = false;
            if (url === `${base}/disconnect`) connected = false;
            if (url === `${base}/models`) return { data: {
                models: [{ id: 'openai/test-model', name: 'Test Model' }],
                connection: { creator_user_id: 'user_test_creator', settings_url: 'https://openrouter.ai/keys/test-hash' },
            } };
            return { data: [] };
        });
        return base;
    };

    it('asks how to connect first, then opens the form with that group\'s providers', async () => {
        openForm();
        expect(screen.queryByRole('combobox', { name: 'Provider' })).toBeNull();
        const options = async () => {
            fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Provider' }));
            const names = (await screen.findAllByRole('option')).map(option => option.textContent);
            fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Escape' });
            return names;
        };
        fireEvent.click(screen.getByRole('radio', { name: SIGN_IN }));
        expect(screen.queryByRole('radio', { name: API_KEY })).toBeNull();
        expect(await options()).toEqual(['GitHub Copilot', 'ChatGPT', 'OpenRouter']);
        expect(screen.getByText('/ Sign in with your account')).toBeVisible();
        fireEvent.click(screen.getByRole('button', { name: 'Back' }));
        fireEvent.click(screen.getByRole('radio', { name: API_KEY }));
        expect(await options()).toEqual(['OpenAI', 'Azure', 'Anthropic', 'Google Gemini', 'OrcaRouter', 'Cheaper Inference',
            'DeepSeek', 'Qwen', 'Kimi', 'GLM', 'Ollama (local)']);
        await chooseProvider('Ollama');
        const warning = screen.getByRole('alert');
        expect(warning).toHaveTextContent(/too weak for Data Formulator's agent/);
        expect(warning).not.toHaveTextContent(/is small/);
        fireEvent.change(modelField(), { target: { value: 'qwen3:8b' } });
        expect(screen.getByRole('alert')).toHaveTextContent(/is small and likely to struggle/);
        await chooseProvider('OpenAI');
        expect(screen.getByLabelText('API Key')).toBeVisible();
    });

    it('offers ChatGPT sign-in only in the local app, where its loopback callback works', () => {
        const store = openForm();
        expect(screen.getByRole('button', { name: 'ChatGPT' })).toBeVisible();
        act(() => store.dispatch(dfActions.setServerConfig({ ...store.getState().serverConfig, IS_LOCAL_MODE: false })));
        expect(screen.queryByRole('button', { name: 'ChatGPT' })).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'GitHub Copilot' })).toBeVisible();
    });

    it('puts Chinese providers first in Chinese, on their China platform, with a region toggle', async () => {
        uiLanguage.value = 'zh-CN';
        try {
            openForm();
            fireEvent.click(screen.getByRole('radio', { name: API_KEY }));
            fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Provider' }));
            expect((await screen.findAllByRole('option')).slice(0, 4).map(option => option.textContent))
                .toEqual(['DeepSeek', 'Qwen', 'Kimi', 'GLM']);
            fireEvent.click(screen.getByRole('option', { name: 'Kimi' }));
            const region = screen.getByRole('group', { name: 'Region' });
            expect(within(region).getByRole('button', { name: 'China' })).toHaveAttribute('aria-pressed', 'true');
            const original = vi.mocked(apiRequest).getMockImplementation()!;
            vi.mocked(apiRequest).mockImplementation((url, options) => url === '/api/model-endpoints/list-models'
                ? Promise.resolve({ data: { models: [] } } as any) : original(url, options));
            fireEvent.change(screen.getByLabelText('API Key', { selector: 'input' }), { target: { value: 'typed-key' } });
            await waitFor(() => expect(vi.mocked(apiRequest).mock.calls.some(([url]) => url === '/api/model-endpoints/list-models')).toBe(true));
            const listing = vi.mocked(apiRequest).mock.calls.filter(([url]) => url === '/api/model-endpoints/list-models').at(-1)!;
            expect(JSON.parse(listing[1]!.body as string)).toMatchObject({ endpoint: 'moonshot', api_base: 'https://api.moonshot.cn/v1' });
            fireEvent.click(within(region).getByRole('button', { name: 'International' }));
            expect(within(region).getByRole('button', { name: 'International' })).toHaveAttribute('aria-pressed', 'true');
        } finally {
            uiLanguage.value = 'en';
        }
    });

    it('opens the form with a provider chosen when its chip on a card is clicked', () => {
        openForm();
        fireEvent.click(screen.getByRole('button', { name: 'Anthropic' }));
        expect(screen.getByText('/ Use an API key')).toBeVisible();
        expect(screen.getByRole('combobox', { name: 'Provider' })).toHaveTextContent('Anthropic');
        expect(screen.getByLabelText('API Key', { selector: 'input' })).toBeVisible();
    });

    it('lists the provider\'s models once a key is entered, and fills the model from the list', async () => {
        openForm();
        const original = vi.mocked(apiRequest).getMockImplementation()!;
        vi.mocked(apiRequest).mockImplementation((url, options) => url === '/api/model-endpoints/list-models'
            ? Promise.resolve({ data: { models: [{ id: 'claude-new', name: 'Claude New' }] } } as any)
            : original(url, options));
        await chooseProvider('Anthropic');
        fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'typed-key' } });
        await waitFor(() => expect(vi.mocked(apiRequest).mock.calls.some(([url]) => url === '/api/model-endpoints/list-models')).toBe(true));
        const listing = vi.mocked(apiRequest).mock.calls.find(([url]) => url === '/api/model-endpoints/list-models')!;
        expect(JSON.parse(listing[1]!.body as string)).toEqual({ endpoint: 'anthropic', api_key: 'typed-key', api_base: '' });
        fireEvent.mouseDown(modelField());
        fireEvent.click(await screen.findByRole('option', { name: /Claude New/ }));
        expect(modelField()).toHaveValue('claude-new');
    });

    // GitHub Copilot finishes through device-code polling; ChatGPT through a browser callback the status reports.
    const mockCopilot = (connected = false, complete = true, provider = 'github_copilot') => {
        const base = `/api/model-endpoints/connections/${provider}`;
        let started = false;
        vi.mocked(apiRequest).mockImplementation(async url => {
            if (url === base + '/start') {
                started = true;
                return { data: provider === 'chatgpt'
                    ? { flow_id: 'copilot-flow', authorization_url: 'https://auth.openai.com/api/accounts/authorize?client_id=dynamic_agent_client', expires_in: 600 }
                    : { flow_id: 'copilot-flow', user_code: 'ABCD-1234', authorization_url: 'https://github.com/login/device', interval: 5, expires_in: 900 } };
            }
            if (url === base && provider === 'chatgpt' && started) {
                if (complete) connected = true;
                return { data: { id: provider, connected, flow: { id: 'copilot-flow', status: complete ? 'connected' : 'pending' } } };
            }
            if (url === base + '/poll') {
                if (complete) connected = true;
                return { data: { id: provider, flow: { id: 'copilot-flow', status: complete ? 'connected' : 'pending' } } };
            }
            if (url === base + '/disconnect') connected = false;
            if (url === base) return { data: { id: provider, connected, flow: null } };
            if (url === base + '/models') return { data: { models: [{ id: 'gpt-4.1', name: 'GPT 4.1' }],
                connection: { login: 'test-user', settings_url: provider === 'chatgpt' ? 'https://chatgpt.com/#settings' : 'https://github.com/settings/copilot' } } };
            return { data: [] };
        });
        return base;
    };

    it.each(['github_copilot', 'chatgpt'])('connects %s and saves a secret-free account reference for the agent harness', async provider => {
        const isChatGPT = provider === 'chatgpt';
        const base = mockCopilot(false, true, provider);
        vi.spyOn(window, 'open').mockReturnValue(null);
        const store = openForm();
        await chooseProvider(isChatGPT ? 'ChatGPT' : 'GitHub Copilot');
        const connect = screen.getByRole('button', { name: isChatGPT ? 'Sign in with ChatGPT' : 'Connect GitHub Copilot' });
        await waitFor(() => expect(connect).toBeEnabled());
        expect(screen.queryByLabelText('API Key')).not.toBeInTheDocument();
        fireEvent.click(connect);
        const picker = await screen.findByRole('combobox', { name: /^Model/ });
        await waitFor(() => expect(picker).toBeEnabled());
        if (!isChatGPT) expect(await screen.findByText('@test-user')).toBeVisible();
        fireEvent.change(picker, { target: { value: 'GPT' } });
        fireEvent.click(await screen.findByRole('option', { name: /GPT 4.1/ }));
        fireEvent.click(screen.getByRole('button', { name: 'Test and save' }));
        await waitFor(() => expect(store.getState().models).toHaveLength(1));
        const saved = store.getState().models[0];
        expect(saved).toMatchObject({ endpoint: provider, connection_id: provider, auth_mode: 'account', model: 'gpt-4.1' });
        const payload = JSON.parse(JSON.stringify(saved));
        expect(payload.connection_id).toBe(provider);
        expect(payload).not.toHaveProperty('api_key');
        expect(payload).not.toHaveProperty('api_base');
        expect(screen.getByRole('link', { name: isChatGPT ? 'Manage on ChatGPT' : 'Manage on GitHub' })).toHaveAttribute('href',
            isChatGPT ? 'https://chatgpt.com/#settings' : 'https://github.com/settings/copilot');
        expect(screen.queryByRole('button', { name: 'Disconnect' })).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
        fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
        expect(screen.getByText(isChatGPT ? 'Disconnect ChatGPT?' : 'Disconnect GitHub Copilot?')).toBeVisible();
        fireEvent.click(screen.getAllByRole('button', { name: 'Disconnect' }).at(-1)!);
        await waitFor(() => expect(apiRequest).toHaveBeenCalledWith(base + '/disconnect', expect.anything()));
        expect(store.getState().models).toHaveLength(1);
    });

    it('displays and copies the Copilot device code and cancels the right provider when switching', async () => {
        const base = mockCopilot(false, false);
        const writeText = vi.fn().mockResolvedValue(undefined);
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
        vi.spyOn(window, 'open').mockReturnValue(null);
        openForm();
        await chooseProvider('GitHub Copilot');
        const connect = screen.getByRole('button', { name: 'Connect GitHub Copilot' });
        await waitFor(() => expect(connect).toBeEnabled());
        fireEvent.click(connect);
        expect(await screen.findByLabelText('Device code')).toHaveTextContent('ABCD-1234');
        expect(screen.getByRole('link', { name: 'Open GitHub' })).toHaveAttribute('href', 'https://github.com/login/device');
        fireEvent.click(screen.getByRole('button', { name: 'Copy device code' }));
        expect(writeText).toHaveBeenCalledWith('ABCD-1234');
        expect(screen.getByRole('button', { name: 'Test and save' })).toBeDisabled();
        await chooseProvider('OpenRouter');
        expect(apiRequest).toHaveBeenCalledWith(base + '/cancel', expect.objectContaining({ body: JSON.stringify({ flow_id: 'copilot-flow' }) }));
        expect(screen.queryByLabelText('Device code')).not.toBeInTheDocument();
        expect(screen.queryByRole('link', { name: 'Manage on GitHub' })).not.toBeInTheDocument();
    });

    it('does not open an about:blank authorization window in the desktop app', async () => {
        window.history.replaceState({}, '', '/?desktop=1');
        mockCopilot(false, false);
        const open = vi.spyOn(window, 'open').mockReturnValue(null);
        openForm();
        await chooseProvider('GitHub Copilot');
        const connect = screen.getByRole('button', { name: 'Connect GitHub Copilot' });
        await waitFor(() => expect(connect).toBeEnabled());
        fireEvent.click(connect);
        expect(await screen.findByRole('link', { name: 'Open GitHub' })).toHaveAttribute('href', 'https://github.com/login/device');
        expect(screen.getByText(modelStrings.model.deviceCodeInstructions)).toBeVisible();
        const click = new MouseEvent('click', { bubbles: true, cancelable: true });
        screen.getByRole('link', { name: 'Open GitHub' }).dispatchEvent(click);
        expect(click.defaultPrevented).toBe(false);
        expect(open).not.toHaveBeenCalled();
    });

    it('cancels a late Copilot authorization start without touching the new provider', async () => {
        const base = mockCopilot(false, false);
        const original = vi.mocked(apiRequest).getMockImplementation()!;
        let finishStart!: (value: any) => void;
        vi.mocked(apiRequest).mockImplementation((url, options) => url === base + '/start'
            ? new Promise(resolve => { finishStart = resolve; }) : original(url, options));
        vi.spyOn(window, 'open').mockReturnValue(null);
        openForm();
        await chooseProvider('GitHub Copilot');
        const connect = screen.getByRole('button', { name: 'Connect GitHub Copilot' });
        await waitFor(() => expect(connect).toBeEnabled());
        fireEvent.click(connect);
        await chooseProvider('OpenAI');
        await act(async () => finishStart({ data: { flow_id: 'late-copilot', user_code: 'ABCD-1234', authorization_url: 'https://github.com/login/device' } }));
        expect(apiRequest).toHaveBeenCalledWith(base + '/cancel', expect.objectContaining({ body: JSON.stringify({ flow_id: 'late-copilot' }) }));
        expect(screen.queryByLabelText('Device code')).not.toBeInTheDocument();
        expect(screen.getByLabelText('API Key')).toBeVisible();
    });

    it('connects OpenRouter and saves only a shared connection reference', async () => {
        const base = mockOpenRouter();
        const popup = { opener: window, location: { href: '' }, close: vi.fn() };
        vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
        const store = openForm();
        await chooseProvider('OpenRouter');
        const connect = screen.getByRole('button', { name: 'Connect OpenRouter' });
        await waitFor(() => expect(connect).toBeEnabled());
        expect(screen.queryByLabelText('API Key')).not.toBeInTheDocument();
        expect(screen.queryByRole('textbox', { name: 'Base URL' })).not.toBeInTheDocument();
        fireEvent.click(connect);
        const model = await screen.findByRole('combobox', { name: /^Model/ });
        await waitFor(() => expect(model).toBeEnabled());
        expect(popup.location.href).toBe('https://openrouter.ai/auth?test-flow');
        expect(popup.opener).toBeNull();
        expect(popup.close).toHaveBeenCalled();
        expect(window.focus).toHaveBeenCalled();
        fireEvent.change(model, { target: { value: 'Test' } });
        fireEvent.click(await screen.findByRole('option', { name: /Test Model/ }));
        fireEvent.click(screen.getByRole('button', { name: 'Test and save' }));
        await waitFor(() => expect(store.getState().models).toHaveLength(1));
        const saved = store.getState().models[0];
        expect(saved).toMatchObject({ endpoint: 'openrouter', model: 'openai/test-model', connection_id: 'openrouter', auth_mode: 'account' });
        const payload = JSON.parse(JSON.stringify(saved));
        expect(payload.connection_id).toBe('openrouter');
        expect(payload).not.toHaveProperty('api_key');
        expect(payload).not.toHaveProperty('api_base');
        const calls = vi.mocked(apiRequest).mock.calls;
        expect(calls.some(([url, options]) => url.includes('test-model') && JSON.parse(options!.body as string).model.connection_id === 'openrouter')).toBe(true);
        expect(calls.some(([url]) => url === base + '/disconnect')).toBe(false);
    });

    it('offers an authorization link for blocked popups and cancels without disconnecting', async () => {
        const base = mockOpenRouter(false, false);
        vi.spyOn(window, 'open').mockReturnValue(null);
        openForm();
        await chooseProvider('OpenRouter');
        const connect = screen.getByRole('button', { name: 'Connect OpenRouter' });
        await waitFor(() => expect(connect).toBeEnabled());
        fireEvent.click(connect);
        expect(await screen.findByRole('link', { name: 'Open OpenRouter' })).toHaveAttribute('href', 'https://openrouter.ai/auth?test-flow');
        expect(screen.getByRole('button', { name: 'Test and save' })).toBeDisabled();
        fireEvent.click(screen.getAllByRole('button', { name: 'Cancel' })[0]);
        await waitFor(() => expect(apiRequest).toHaveBeenCalledWith(base + '/cancel', expect.objectContaining({
            body: JSON.stringify({ flow_id: 'test-flow' }),
        })));
        expect(screen.queryByText('Waiting for authorization...')).not.toBeInTheDocument();
        expect(vi.mocked(apiRequest).mock.calls.some(([url]) => url === base + '/disconnect')).toBe(false);
    });

    it('resumes authorization in the existing popup after signup', async () => {
        const base = mockOpenRouter(false, false);
        const popup = { opener: window, closed: false, location: { href: '' }, close: vi.fn(), focus: vi.fn() };
        const open = vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
        openForm();
        await chooseProvider('OpenRouter');
        const connect = screen.getByRole('button', { name: 'Connect OpenRouter' });
        await waitFor(() => expect(connect).toBeEnabled());
        fireEvent.click(connect);
        const resume = await screen.findByRole('link', { name: 'Open OpenRouter' });
        popup.location.href = 'https://openrouter.ai/workspaces/default';
        fireEvent.click(resume);
        expect(popup.location.href).toBe('https://openrouter.ai/auth?test-flow');
        expect(popup.focus).toHaveBeenCalled();
        expect(open).toHaveBeenCalledTimes(1);
        expect(vi.mocked(apiRequest).mock.calls.filter(([url]) => url === base + '/start')).toHaveLength(1);
    });

    it('tracks a replacement popup when the initial window was closed', async () => {
        mockOpenRouter(false, false);
        const initial = { opener: window, closed: false, location: { href: '' }, close: vi.fn() };
        const replacement = { opener: window, close: vi.fn() };
        vi.spyOn(window, 'open').mockReturnValueOnce(initial as unknown as Window)
            .mockReturnValueOnce(replacement as unknown as Window);
        openForm();
        await chooseProvider('OpenRouter');
        const connect = screen.getByRole('button', { name: 'Connect OpenRouter' });
        await waitFor(() => expect(connect).toBeEnabled());
        fireEvent.click(connect);
        const resume = await screen.findByRole('link', { name: 'Open OpenRouter' });
        initial.closed = true;
        fireEvent.click(resume);
        expect(replacement.opener).toBeNull();
        fireEvent.click(screen.getAllByRole('button', { name: 'Cancel' })[0]);
        expect(replacement.close).toHaveBeenCalled();
    });

    it('verifies callback notifications with the backend before completing authorization', async () => {
        const base = mockOpenRouter(false, false);
        const original = vi.mocked(apiRequest).getMockImplementation()!;
        let completed = false;
        vi.mocked(apiRequest).mockImplementation((url, options) => completed && url === base
            ? Promise.resolve({ data: { id: 'openrouter', connected: true, flow: { id: 'test-flow', status: 'connected' } } })
            : original(url, options));
        let channel!: { onmessage: (() => void) | null; close: ReturnType<typeof vi.fn> };
        vi.stubGlobal('BroadcastChannel', class {
            onmessage = null;
            close = vi.fn();
            constructor(public name: string) {
                expect(name).toBe('df-model-auth:test-flow');
                channel = this;
            }
        });
        vi.spyOn(window, 'open').mockReturnValue(null);
        openForm();
        await chooseProvider('OpenRouter');
        const connect = screen.getByRole('button', { name: 'Connect OpenRouter' });
        await waitFor(() => expect(connect).toBeEnabled());
        fireEvent.click(connect);
        await screen.findByRole('link', { name: 'Open OpenRouter' });
        await act(async () => { channel.onmessage?.(); });
        expect(screen.getByText('Waiting for authorization...')).toBeVisible();
        completed = true;
        await act(async () => { channel.onmessage?.(); });
        expect(await screen.findByText('Connected')).toBeVisible();
        expect(channel.close).toHaveBeenCalled();
        expect(window.focus).toHaveBeenCalled();
    });

    it('checks authorization immediately when the application regains focus', async () => {
        const base = mockOpenRouter(false, false);
        vi.spyOn(window, 'open').mockReturnValue(null);
        openForm();
        await chooseProvider('OpenRouter');
        const connect = screen.getByRole('button', { name: 'Connect OpenRouter' });
        await waitFor(() => expect(connect).toBeEnabled());
        fireEvent.click(connect);
        await screen.findByRole('link', { name: 'Open OpenRouter' });
        await act(async () => undefined);
        const before = vi.mocked(apiRequest).mock.calls.filter(([url]) => url === base).length;
        await act(async () => { fireEvent.focus(window); });
        expect(vi.mocked(apiRequest).mock.calls.filter(([url]) => url === base)).toHaveLength(before + 1);
    });

    it('cancels a late authorization start after switching provider', async () => {
        const base = mockOpenRouter(false, false);
        const original = vi.mocked(apiRequest).getMockImplementation()!;
        let finishStart!: (value: any) => void;
        vi.mocked(apiRequest).mockImplementation((url, options) => url === base + '/start'
            ? new Promise(resolve => { finishStart = resolve; }) : original(url, options));
        vi.spyOn(window, 'open').mockReturnValue(null);
        openForm();
        await chooseProvider('OpenRouter');
        const connect = screen.getByRole('button', { name: 'Connect OpenRouter' });
        await waitFor(() => expect(connect).toBeEnabled());
        fireEvent.click(connect);
        await chooseProvider('OpenAI');
        await act(async () => finishStart({ data: { flow_id: 'late-flow', authorization_url: 'https://openrouter.ai/auth' } }));
        expect(apiRequest).toHaveBeenCalledWith(base + '/cancel', expect.objectContaining({ body: JSON.stringify({ flow_id: 'late-flow' }) }));
        expect(screen.queryByRole('link', { name: 'Open OpenRouter' })).not.toBeInTheDocument();
        expect(screen.getByLabelText('API Key')).toBeVisible();
    });

    it('retains the account when a model is removed and prevents duplicate copies', async () => {
        const base = mockOpenRouter(true);
        const store = openForm({ id: 'account-model', endpoint: 'openrouter', model: 'openai/test-model',
            connection_id: 'openrouter', auth_mode: 'account' });
        await screen.findByText('Connected');
        fireEvent.click(screen.getByRole('button', { name: 'Copy details' }));
        expect(screen.getByRole('button', { name: 'Test and save' })).toBeDisabled();
        fireEvent.click(screen.getByRole('button', { name: 'Remove Model' }));
        expect(store.getState().models).toHaveLength(0);
        expect(vi.mocked(apiRequest).mock.calls.some(([url]) => url === base + '/disconnect')).toBe(false);
    });

    it('confirms disconnect and retains model configurations with reset test status', async () => {
        const base = mockOpenRouter(true);
        const store = openForm({ id: 'account-model', endpoint: 'openrouter', model: 'openai/test-model',
            connection_id: 'openrouter', auth_mode: 'account' });
        await screen.findByText('Connected');
        act(() => store.dispatch(dfActions.updateModelStatus({ id: 'account-model', status: 'ok', message: '' })));
        expect(screen.getByRole('link', { name: 'Manage on OpenRouter' })).toBeVisible();
        expect(screen.queryByRole('button', { name: 'Disconnect' })).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
        expect(screen.getByRole('button', { name: 'Disconnect' })).toBeVisible();
        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
        expect(screen.queryByRole('button', { name: 'Disconnect' })).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
        fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
        expect(screen.getByText('Disconnect OpenRouter?')).toBeVisible();
        fireEvent.click(screen.getAllByRole('button', { name: 'Disconnect' }).at(-1)!);
        await waitFor(() => expect(apiRequest).toHaveBeenCalledWith(base + '/disconnect', expect.anything()));
        await waitFor(() => expect(screen.queryByText('Connected')).not.toBeInTheDocument());
        expect(store.getState().models).toHaveLength(1);
        expect(store.getState().testedModels.find(model => model.id === 'account-model')?.status).toBe('unknown');
    });

    it('shows discovery failure with retry and never enables an unverified selection', async () => {
        const base = mockOpenRouter(true);
        const original = vi.mocked(apiRequest).getMockImplementation()!;
        vi.mocked(apiRequest).mockImplementation((url, options) => url === base + '/models'
            ? Promise.reject(new Error('Discovery unavailable')) : original(url, options));
        openForm();
        await chooseProvider('OpenRouter');
        expect(await screen.findByRole('alert')).toHaveTextContent('Discovery unavailable');
        expect(screen.queryByText('Connected')).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled();
        expect(screen.queryByRole('button', { name: 'Reconnect' })).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Test and save' })).toBeDisabled();
    });

    it('shows two inline account actions beside the status and keeps model refresh separate', async () => {
        const base = mockOpenRouter(true, false);
        openForm();
        await chooseProvider('OpenRouter');
        await screen.findByText('Connected');
        expect(screen.queryByText(/user_test_creator/)).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Reconnect' })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Authorize again...' })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Connection actions' })).not.toBeInTheDocument();
        const manage = screen.getByRole('link', { name: 'Manage on OpenRouter' });
        const disconnect = screen.getByRole('button', { name: 'Disconnect' });
        expect(manage).toHaveAttribute('href', 'https://openrouter.ai/keys/test-hash');
        expect(manage).toHaveAttribute('target', '_blank');
        expect(manage).toHaveAttribute('rel', 'noopener noreferrer');
        expect(disconnect).toBeEnabled();
        const refresh = screen.getByRole('button', { name: 'Refresh models' });
        fireEvent.click(refresh);
        await screen.findByText('Connected');
        expect(vi.mocked(apiRequest).mock.calls.filter(([url]) => url === base + '/models')).toHaveLength(2);
        expect(vi.mocked(apiRequest).mock.calls.some(([url]) => url === base + '/start')).toBe(false);
    });

    it('offers reconnect only for an authorization failure', async () => {
        const base = mockOpenRouter(true, false);
        const original = vi.mocked(apiRequest).getMockImplementation()!;
        vi.mocked(apiRequest).mockImplementation((url, options) => url === base + '/models'
            ? Promise.reject(new ApiRequestError({ code: 'AUTH_EXPIRED', message: 'Connect again.' }, 401)) : original(url, options));
        openForm();
        await chooseProvider('OpenRouter');
        expect(await screen.findByText('Authorization expired')).toBeVisible();
        expect(screen.getByRole('button', { name: 'Reconnect' })).toBeEnabled();
        expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
        expect(screen.getByRole('combobox', { name: /^Model/ })).toBeDisabled();
        vi.spyOn(window, 'open').mockReturnValue(null);
        fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
        expect(await screen.findByRole('link', { name: 'Open OpenRouter' })).toBeVisible();
    });

    it('shows server-managed details without disabled form controls and preserves copying', async () => {
        openForm({ id: 'managed', endpoint: 'azure', model: 'team-assistant',
            small_model: 'team-small',
            api_base: 'https://resource.example', api_version: '2025-04-01-preview',
            api_key: '', auth_mode: 'azure_identity', is_global: true });
        expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
        expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
        expect(screen.queryByRole('group', { name: 'Authentication' })).not.toBeInTheDocument();
        expect(screen.getByText('https://resource.example')).toBeVisible();
        expect(screen.getByText('2025-04-01-preview')).toBeVisible();
        expect(screen.getByRole('button', { name: 'Test model' })).toBeEnabled();
        fireEvent.click(screen.getByRole('button', { name: 'Copy details' }));
        expect(screen.getByRole('textbox', { name: /Endpoint URL/ })).toBeEnabled();
        expect(screen.getByRole('textbox', { name: /Model deployment/ })).toHaveValue('team-assistant');
        expect(screen.queryByText(/team-small/)).not.toBeInTheDocument();
    });

    it('drops a leftover Small Model when a saved model is edited, and lists just the model', async () => {
        const store = openForm({ id: 'pair', endpoint: 'openai', model: 'main-model', small_model: 'old-small', api_key: 'private-key' } as any);
        expect(screen.queryByText('old-small')).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
        fireEvent.click(screen.getByRole('button', { name: 'Test and save' }));
        await waitFor(() => expect(screen.getByRole('button', { name: 'Edit' })).toBeVisible());
        const request = vi.mocked(apiRequest).mock.calls.find(([url]) => url === '/api/agent/test-model')!;
        expect(JSON.parse(request[1]!.body as string).model).not.toHaveProperty('small_model');
        expect(store.getState().models[0]).not.toHaveProperty('small_model');
        expect(screen.getAllByText('main-model')[0]).toBeVisible();
    });

    it.each([
        ['azure', 'https://fxdata-eastus2.openai.azure.com', 'Azure \u00b7 fxdata-eastus2'],
        ['azure', 'https://team.services.ai.azure.com/api', 'Azure \u00b7 team'],
        ['azure', 'https://team.cognitiveservices.azure.com', 'Azure \u00b7 team'],
        ['azure', 'https://team.openai.azure.com:8443', 'Azure \u00b7 team:8443'],
        ['azure', 'https://team.openai.azure.com.example.org', 'Azure \u00b7 team.openai.azure.com.example.org'],
        ['azure', '', 'Azure'],
        ['ollama', '', 'Ollama \u00b7 localhost:11434'],
        ['ollama', 'http://inference.internal:11435/api', 'Ollama \u00b7 inference.internal:11435'],
        ['ollama', 'http://[::1]:11434', 'Ollama \u00b7 [::1]:11434'],
        ['openai', 'https://api.openai.com/v1/', 'OpenAI'],
        ['openai', 'https://api.openai.com:8443/v1', 'OpenAI \u00b7 api.openai.com:8443'],
        ['openai', 'https://user:secret@proxy.example:8443/v1?token=secret', 'OpenAI \u00b7 proxy.example:8443'],
        ['openai', 'not a URL', 'OpenAI'],
        ['openai', 'file:///tmp/model', 'OpenAI'],
        ['github_copilot', 'https://api.githubcopilot.com', 'GitHub Copilot'],
    ])('identifies the %s connection from %s in its sidebar header', (endpoint, apiBase, label) => {
        openForm({ id: 'endpoint-label', endpoint, model: 'main-model', api_base: apiBase, is_global: true });
        // The list entry's header sits right above the model name.
        expect(screen.getAllByText('main-model').map(name => name.previousElementSibling?.textContent)).toContain(label);
    });

    it('does not save an edit when the model test fails', async () => {
        const original = { id: 'pair', endpoint: 'openai', model: 'main-model', api_key: 'private-key' };
        const store = openForm(original);
        const originalRequest = vi.mocked(apiRequest).getMockImplementation()!;
        vi.mocked(apiRequest).mockImplementation((url, options) => url === '/api/agent/test-model'
            ? Promise.reject(new ApiRequestError({ code: 'AGENT_ERROR', message: 'Model failed' }, 400))
            : originalRequest(url, options));
        fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
        fireEvent.change(modelField(), { target: { value: 'other-model' } });
        fireEvent.click(screen.getByRole('button', { name: 'Test and save' }));
        expect(await screen.findByText('Model failed')).toBeVisible();
        expect(store.getState().models).toEqual([original]);
        expect(store.getState().testedModels.find(model => model.id === 'pair')?.status).toBe('error');
    });

    it('never renders a saved key in details and preserves editing and cancel', async () => {
        openForm({ id: 'personal', endpoint: 'openai', model: 'my-model',
            api_key: 'saved-secret', api_base: '', api_version: '' });
        expect(screen.queryByDisplayValue('saved-secret')).not.toBeInTheDocument();
        expect(screen.getByText('API Key')).toBeVisible();
        expect(screen.getByText('https://api.openai.com/v1')).toBeVisible();
        fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
        expect(screen.getByLabelText('API Key')).toHaveValue('saved-secret');
        expect(screen.getByLabelText('API Key')).toHaveAttribute('type', 'password');
        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
        expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
        expect(screen.queryByDisplayValue('saved-secret')).not.toBeInTheDocument();
    });

    it('starts with just the choice of how to connect', () => {
        openForm();
        expect(screen.getByRole('radio', { name: SIGN_IN })).toBeVisible();
        expect(screen.getByRole('radio', { name: API_KEY })).toBeVisible();
        expect(screen.queryByRole('radiogroup', { name: 'Provider' })).toBeNull();
        expect(screen.queryByRole('combobox', { name: /^Model/ }) ?? screen.queryByRole('textbox', { name: /^Model/ })).toBeNull();
        expect(screen.getByRole('button', { name: 'Test and save' })).toBeDisabled();
        expect(screen.queryByRole('radio', { name: /^Recent configurations/ })).not.toBeInTheDocument();
    });

    it.each(['OpenAI', 'Azure', 'Ollama'])(
        '%s does not treat a suggested model as a selected model', async provider => {
        openForm();
        await chooseProvider(provider);
        if (provider === 'Azure') fireEvent.click(screen.getByRole('button', { name: 'Enter manually' }));
        const model = modelField();
        expect(model).toHaveValue('');
        expect(screen.getByRole('button', { name: 'Test and save' })).toBeDisabled();
    });

    it('offers recent configurations as a third card whose page prefills the new model form', async () => {
        vi.mocked(apiRequest).mockResolvedValue({ data: [{ endpoint: 'azure', model: 'recent-deployment',
            small_model: 'recent-small',
            api_base: 'https://recent.example', api_version: '2025-04-01-preview', auth_mode: 'key' }] } as any);
        openForm();
        const recent = await screen.findByRole('radio', { name: /^Recent configurations/ });
        expect(screen.queryAllByRole('combobox')).toHaveLength(0);
        expect(screen.getByRole('radio', { name: SIGN_IN })).toBeVisible();
        fireEvent.click(recent);
        expect(screen.queryByRole('radio', { name: SIGN_IN })).not.toBeInTheDocument();
        expect(screen.getByText('/ Recent configurations')).toBeVisible();
        fireEvent.click(screen.getByRole('listitem', { name: /Azure \/ recent-deployment/ }));
        expect(screen.getByText('/ Use an API key')).toBeVisible();
        expect(screen.getByRole('textbox', { name: /Model deployment/ })).toHaveValue('recent-deployment');
        expect(screen.queryByDisplayValue('recent-small')).not.toBeInTheDocument();
        expect(screen.getByRole('textbox', { name: /Endpoint URL/ })).toHaveValue('https://recent.example');
        expect(screen.getByRole('textbox', { name: 'API Version' })).toHaveValue('2025-04-01-preview');
        expect(screen.getByLabelText('API Key', { selector: 'input' })).toHaveValue('');
        expect(screen.getByRole('button', { name: 'Test and save' })).toBeDisabled();
    });

    it('does not offer recent configurations when editing an existing model', async () => {
        vi.mocked(apiRequest).mockResolvedValue({ data: [{ endpoint: 'openai', model: 'recent-model',
            api_base: '', api_version: '', auth_mode: 'key' }] } as any);
        openForm({ id: 'existing', endpoint: 'openai', model: 'existing-model', api_key: 'key', api_base: '', api_version: '' });
        await waitFor(() => expect(apiRequest).toHaveBeenCalled());
        fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
        expect(screen.queryByRole('radio', { name: /^Recent configurations/ })).not.toBeInTheDocument();
        expect(modelField()).toHaveValue('existing-model');
        fireEvent.click(screen.getByRole('button', { name: 'Add Model' }));
        expect(await screen.findByRole('radio', { name: /^Recent configurations/ })).toBeVisible();
    });

    it('copies a personal model without modifying the original', async () => {
        const original: ModelConfig = { id: 'original', endpoint: 'openai', model: 'original-model',
            api_key: 'saved-secret', api_base: 'https://custom.example/v1', api_version: '' };
        const store = openForm(original);
        const edit = screen.getByRole('button', { name: 'Edit' });
        const copy = screen.getByRole('button', { name: 'Copy details' });
        expect(edit).toBeVisible();
        fireEvent.click(copy);
        expect(modelField()).toHaveValue('original-model');
        expect(screen.getByLabelText('Base URL')).toHaveValue(original.api_base);
        expect(screen.getByLabelText('API Key')).toHaveValue('saved-secret');
        expect(screen.getByLabelText('API Key')).toHaveAttribute('type', 'password');
        expect(screen.getByRole('button', { name: 'Test and save' })).toBeDisabled();
        fireEvent.change(modelField(), { target: { value: 'copied-model' } });
        fireEvent.click(screen.getByRole('button', { name: 'Test and save' }));
        await waitFor(() => expect(store.getState().models).toHaveLength(2));
        expect(store.getState().models.find(model => model.id === original.id)).toEqual(original);
        expect(store.getState().models.find(model => model.id !== original.id))
            .toMatchObject({ model: 'copied-model', endpoint: original.endpoint, api_base: original.api_base });
    });

    it('uses icons for untested, pending and passed states, and a labeled retry for failure', async () => {
        const model: ModelConfig = { id: 'status-model', endpoint: 'openai', model: 'my-model',
            api_key: 'test-key', api_base: '', api_version: '' };
        const store = openForm(model);
        const setStatus = (status: 'ok' | 'error' | 'testing') => act(() => {
            store.dispatch(dfActions.updateModelStatus({ id: model.id, status, message: '' }));
        });

        expect(screen.getByRole('button', { name: 'Test model' })).toBeEnabled();

        setStatus('testing');
        expect(screen.getByRole('button', { name: 'Testing…' })).toBeDisabled();
        expect(screen.getByRole('progressbar')).toBeInTheDocument();

        setStatus('ok');
        const passed = screen.getByRole('button', { name: 'Test passed' });
        expect(passed).toBeEnabled();

        setStatus('error');
        const retry = screen.getByRole('button', { name: 'Test failed, retry' });
        expect(retry).toBeEnabled();
        fireEvent.click(retry);
        expect(screen.getByRole('button', { name: 'Testing…' })).toBeDisabled();
        await waitFor(() => expect(screen.getByRole('button', { name: 'Test passed' })).toBeEnabled());
    });

    it('fills endpoint, deployment, and API version from a pasted Azure Target URI', async () => {
        openForm();
        await chooseProvider('Azure');
        fireEvent.click(screen.getByRole('button', { name: 'Enter manually' }));
        const endpoint = screen.getByRole('textbox', { name: /Endpoint URL/ });
        const deployment = screen.getByRole('textbox', { name: /Model deployment/ });
        fireEvent.paste(endpoint, { clipboardData: { getData: () =>
            'https://resource.openai.azure.com/openai/deployments/team-assistant/chat/completions?api-version=2025-04-01-preview',
        } });
        expect(endpoint).toHaveValue('https://resource.openai.azure.com');
        expect(deployment).toHaveValue('team-assistant');
        expect(screen.getByRole('textbox', { name: 'API Version' })).toHaveValue('2025-04-01-preview');
        expect(screen.getByRole('button', { name: 'Test and save' })).toBeEnabled();
    });

    it('requires both endpoint and key in Azure API-key mode', async () => {
        openForm();
        await chooseProvider('Azure');
        fireEvent.click(screen.getByRole('button', { name: 'API Key' }));
        fireEvent.change(screen.getByRole('textbox', { name: /Model deployment/ }), { target: { value: 'deployment' } });
        fireEvent.change(screen.getByLabelText('API Key', { selector: 'input' }), { target: { value: 'test-secret' } });
        expect(screen.getByRole('button', { name: 'Test and save' })).toBeDisabled();
        fireEvent.change(screen.getByRole('textbox', { name: /Endpoint URL/ }), { target: { value: 'https://resource.example' } });
        expect(screen.getByRole('button', { name: 'Test and save' })).toBeEnabled();
        fireEvent.change(screen.getByLabelText('API Key', { selector: 'input' }), { target: { value: '' } });
        expect(screen.getByRole('button', { name: 'Test and save' })).toBeDisabled();
    });

    it('offers only API-key sign-in for Azure models added on a hosted server', async () => {
        openForm(undefined, false, false);
        await chooseProvider('Azure');
        expect(screen.queryByRole('button', { name: 'Azure CLI' })).not.toBeInTheDocument();
        fireEvent.change(screen.getByRole('textbox', { name: /Model deployment/ }), { target: { value: 'deployment' } });
        fireEvent.change(screen.getByRole('textbox', { name: /Endpoint URL/ }), { target: { value: 'https://resource.example' } });
        expect(screen.getByRole('button', { name: 'Test and save' })).toBeDisabled();
        fireEvent.change(screen.getByLabelText('API Key', { selector: 'input' }), { target: { value: 'test-secret' } });
        expect(screen.getByRole('button', { name: 'Test and save' })).toBeEnabled();
    });

    it('allows Ollama with only a model and keeps its optional key under Advanced', async () => {
        const store = openForm();
        await chooseProvider('Ollama');
        expect(screen.getByRole('textbox', { name: 'Base URL' })).toHaveAttribute('placeholder', 'http://localhost:11434');
        expect(screen.getByLabelText('API key (optional)')).not.toBeVisible();
        fireEvent.change(modelField(), { target: { value: 'llama3.2' } });
        fireEvent.click(screen.getByRole('button', { name: 'Test and save' }));
        await waitFor(() => expect(store.getState().models).toHaveLength(1));
        expect(store.getState().models[0]).toMatchObject({ endpoint: 'ollama', model: 'llama3.2', api_key: '', api_base: '' });
    });

    it('keeps optional URL overrides under Advanced for hosted providers', async () => {
        openForm();
        await chooseProvider('OpenAI');
        expect(screen.getByLabelText('Base URL')).not.toBeVisible();
        expect(screen.getByLabelText('API Key')).toBeVisible();
        fireEvent.click(screen.getByRole('button', { name: 'Advanced settings' }));
        expect(await screen.findByRole('textbox', { name: 'Base URL' })).toBeVisible();
    });

    it('cancels a dirty new-model form back to the list when no model exists yet', async () => {
        const store = openForm();
        await chooseProvider('OpenAI');
        fireEvent.change(modelField(), { target: { value: 'unsaved-model' } });
        fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'unsaved-key' } });
        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
        // The form is gone: the dialog is back to the list view, and nothing was saved.
        expect(screen.queryByRole('combobox', { name: 'Provider' })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Test and save' })).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: modelStrings.model.addModel })).toBeVisible();
        expect(store.getState().models).toEqual([]);
        // Reopening the form starts clean: nothing from the cancelled form survives.
        fireEvent.click(screen.getByRole('button', { name: modelStrings.model.addModel }));
        expect(screen.getByRole('button', { name: 'Test and save' })).toBeDisabled();
        expect(screen.queryByDisplayValue('unsaved-model')).not.toBeInTheDocument();
        expect(screen.queryByDisplayValue('unsaved-key')).not.toBeInTheDocument();
        expect(store.getState().models).toEqual([]);
    });

    it('clears credentials and incompatible values when switching providers', async () => {
        openForm();
        await chooseProvider('OpenAI');
        fireEvent.change(modelField(), { target: { value: 'previous-model' } });
        fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'test-secret' } });
        fireEvent.click(screen.getByRole('button', { name: 'Show API keys' }));
        fireEvent.click(screen.getByRole('button', { name: 'Advanced settings' }));
        fireEvent.change(screen.getByRole('textbox', { name: 'Base URL' }), { target: { value: 'https://previous.example' } });
        await chooseProvider('Anthropic');
        expect(modelField()).toHaveValue('');
        expect(screen.getByLabelText('API Key')).toHaveValue('');
        expect(screen.getByLabelText('API Key')).toHaveAttribute('type', 'password');
        expect(screen.getByLabelText('Base URL')).toHaveValue('');
        await waitFor(() => expect(screen.getByLabelText('Base URL')).not.toBeVisible());
    });
});

describe('Model connection Target URI', () => {
    it('extracts the endpoint, deployment and API version', () => {
        expect(parseAzureTargetUri(
            ' https://resource.openai.azure.com/openai/deployments/team-assistant/chat/completions?api-version=2025-04-01-preview ',
        )).toEqual({
            apiBase: 'https://resource.openai.azure.com',
            model: 'team-assistant',
            apiVersion: '2025-04-01-preview',
        });
    });

    it('supports missing versions and encoded deployment names', () => {
        expect(parseAzureTargetUri('https://resource.example/openai/deployments/team%20model/responses'))
            .toEqual({ apiBase: 'https://resource.example', model: 'team model', apiVersion: null });
    });

    it.each([
        'https://resource.openai.azure.com',
        'https://resource.openai.azure.com/openai/v1/',
        'https://resource.example/custom/deployments/model/chat/completions',
        'https://user:secret@resource.example/openai/deployments/model/chat/completions',
        'https://resource.example/openai/deployments/%zz/chat/completions',
        'not a URL',
    ])('leaves other inputs untouched: %s', value => {
        expect(parseAzureTargetUri(value)).toBeNull();
    });
});

describe('Model selection button', () => {
    const azure = (model: string): ModelConfig => ({ id: `global-azure-${model}`, endpoint: 'azure', model, is_global: true });
    const loadGlobals = (preloaded: Partial<ReturnType<typeof dataFormulatorReducer>>, globals: ModelConfig[]) => {
        const initial = dataFormulatorReducer(undefined, { type: 'test/init' });
        const store = configureStore({ reducer: dataFormulatorReducer, preloadedState: { ...initial, ...preloaded } });
        store.dispatch(fetchGlobalModelList.fulfilled(globals, 'request'));
        return store;
    };

    it('replaces a remembered selection that is no longer configured', () => {
        const store = loadGlobals({ selectedModelId: 'global-azure-retired' }, [azure('current'), azure('other')]);
        expect(store.getState().selectedModelId).toBe('global-azure-current');
        render(<Provider store={store}><ModelSelectionButton /></Provider>);
        expect(screen.getByRole('button', { name: 'Select a model' }).textContent).toBe('current');
    });

    it('keeps a selection that is still available, including a personal model', () => {
        const personal: ModelConfig = { id: 'personal', endpoint: 'openai', model: 'mine', api_key: 'test-key' };
        expect(loadGlobals({ selectedModelId: 'global-azure-other' }, [azure('current'), azure('other')])
            .getState().selectedModelId).toBe('global-azure-other');
        expect(loadGlobals({ models: [personal], selectedModelId: 'personal' }, [azure('current')])
            .getState().selectedModelId).toBe('personal');
    });

    it('shows the selected model name when its test failed, and asks to select only without a model', () => {
        const store = loadGlobals({}, [azure('current')]);
        store.dispatch(dfActions.updateModelStatus({ id: 'global-azure-current', status: 'error', message: 'unreachable' }));
        render(<Provider store={store}><ModelSelectionButton /></Provider>);
        expect(screen.getByRole('button', { name: 'Select a model' }).textContent).toBe('current');
        cleanup();
        render(<Provider store={loadGlobals({}, [])}><ModelSelectionButton /></Provider>);
        expect(screen.getByRole('button', { name: 'Select a model' }).textContent).toBe(modelStrings.model.selectModels);
    });
});

describe('First-run model setup', () => {
    beforeEach(() => {
        vi.spyOn(window, 'focus').mockImplementation(() => undefined);
    });

    // The first-run screen renders the inline variant with no models and no selection.
    const openFirstRun = (customModelsDisabled: boolean) => {
        const initial = dataFormulatorReducer(undefined, { type: 'test/init' });
        const store = configureStore({
            reducer: dataFormulatorReducer,
            preloadedState: { ...initial, models: [], globalModels: [], selectedModelId: undefined,
                serverConfig: { ...initial.serverConfig, IS_LOCAL_MODE: false, DISABLE_CUSTOM_MODELS: customModelsDisabled } },
        });
        render(<Provider store={store}><ModelSelectionButton appearance="inline" /></Provider>);
        fireEvent.click(screen.getByRole('button', { name: 'Select a model' }));
        return store;
    };

    it('explains the empty list when user models are disabled by policy', () => {
        openFirstRun(true);
        expect(screen.queryByRole('button', { name: modelStrings.model.addModel })).toBeNull();
        expect(screen.getByText(modelStrings.model.serverManagedTooltip)).toBeTruthy();
    });

    it('shows no policy note when user models are allowed', () => {
        openFirstRun(false);
        expect(screen.queryByText(modelStrings.model.serverManagedTooltip)).toBeNull();
    });
});
