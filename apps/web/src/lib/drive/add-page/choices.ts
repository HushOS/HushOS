import { rememberedName } from './sender-name';

/* What the person chose on the page: the name as each file is sealed, the location as files are chosen. */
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
