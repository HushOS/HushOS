import { createFileRoute } from '@tanstack/react-router';
import { AddPageScreen } from '@/components/drive/add-page/add-page';
import { cardMeta, publicOrigin } from '@/lib/site/social';

/*
 * A link that lets people add files, opened by anyone (components/drive/add-page). The path token
 * names it; the part after the # opens it on this device and is never sent. While the server doesn't
 * offer these links (DRIVE_ADD_LINKS_ENABLED) it knows none, and the page says the link no longer works.
 */
export const Route = createFileRoute('/add/$token')({
    // The same card for every link: its title is locked, and never in its preview.
    loader: () => ({ origin: publicOrigin() }),
    head: ({ loaderData }) => ({
        meta: [
            { title: 'Add files · HushOS' },
            /* A link is for the people it was sent to, never a search result. */
            { name: 'robots', content: 'noindex' },
            ...(loaderData
                ? cardMeta({
                      origin: loaderData.origin,
                      card: 'add',
                      title: 'Add files with a link',
                      description:
                          'Choose them in your browser. They’re locked on your device before they’re sent.',
                  })
                : []),
        ],
    }),
    component: AddRoute,
});

function AddRoute() {
    return <AddPageScreen token={Route.useParams().token} />;
}
