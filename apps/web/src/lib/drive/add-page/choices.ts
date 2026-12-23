import { rememberedName } from './sender-name';

/* What the person chose on the page, as the sender reads it when it makes a file ready and seals it. */
export type Choices = ReturnType<typeof createChoices>;
export function createChoices() {
    let from = rememberedName();
    let keepLocation = false;
    return {
        from: () => from,
        keepLocation: () => keepLocation,
        setFrom: (name: string | null) => void (from = name),
        setKeepLocation: (keep: boolean) => void (keepLocation = keep),
    };
}
