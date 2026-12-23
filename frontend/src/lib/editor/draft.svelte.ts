import { SvelteSet } from 'svelte/reactivity';
import { PersistedState } from 'runed';
import * as z from 'zod/mini';
import { zExecutionRequest, type SavedScriptResponse } from '#lib/api/index.ts';

/** The script open in the editor, under the names the API gives a saved script */
export type Draft = Pick<SavedScriptResponse, 'name' | 'script' | 'lang' | 'lang_version'> & {
    script_id: string | null;
};

// Not synced across tabs, so two tabs can edit two scripts
export const draft = new PersistedState<Draft>(
    'editorDraft',
    {
        script_id: null,
        name: '',
        script: '',
        ...z.pick(zExecutionRequest, { lang: true, lang_version: true }).parse({}),
    },
    { syncTabs: false },
);

// Identify the open document across async saves and reads. Editing in place keeps its identity.
export const pendingSaves = new SvelteSet<number>();
let version = $state(0);
export function draftVersion(): number {
    return version;
}

// ScriptActions is remounted whenever the options panel reopens. Keep upload
// ordering next to the shared draft so a previous panel cannot win the race.
let uploadSequence = 0;
export function beginUpload(): () => boolean {
    const document = version;
    const selection = ++uploadSequence;
    return () => version === document && selection === uploadSequence;
}

export function replaceDraft(next: Draft): void {
    version++;
    draft.current = next;
}

export function openScript({ script_id, name, script, lang, lang_version }: SavedScriptResponse): void {
    replaceDraft({ script_id, name, script, lang, lang_version });
}

export function newScript(): void {
    replaceDraft({ ...draft.current, script_id: null, name: '', script: '' });
}
