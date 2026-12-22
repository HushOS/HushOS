import { type RefObject, useEffect, useRef } from 'react';

/*
 * The server draws the sign-in and sign-up forms, so a person, or the browser's own password
 * manager, can fill them in before the page's script has loaded. What is in the boxes then never
 * reached the form's state: the next Enter would find them empty, and empty them. `take` gets
 * each box that was filled in, once, as the form comes to life. Nothing is sent: whoever pressed
 * Enter too early presses it again. A form only the script draws needs none of this.
 */
export function useTypedEarly(
    take: (box: HTMLInputElement) => void,
): RefObject<HTMLFormElement | null> {
    const form = useRef<HTMLFormElement>(null);
    useEffect(() => {
        for (const box of form.current?.elements ?? [])
            // Other than as the server drew it (`defaultValue`), so not what the page itself put there.
            if (box instanceof HTMLInputElement && box.value !== box.defaultValue) take(box);
        // Only what was there before the script; what comes after goes through the form itself.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    return form;
}
