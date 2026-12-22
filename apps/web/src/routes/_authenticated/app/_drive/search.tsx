import { createFileRoute, useLocation, useNavigate } from '@tanstack/react-router';
import { SearchView } from '@/components/drive/search-view';
import { searchFromHash, searchHash } from '@/lib/platform/search';

export const Route = createFileRoute('/_authenticated/app/_drive/search')({
    head: () => ({ meta: [{ title: 'Search · HushOS' }] }),
    component: DriveSearchPage,
});

function DriveSearchPage() {
    const hash = useLocation({ select: (location) => location.hash });
    const navigate = useNavigate();
    return (
        <SearchView
            query={searchFromHash(hash)}
            // In place: back leaves the page, not each letter.
            onQuery={(query) =>
                void navigate({
                    to: '/app/search',
                    hash: query ? searchHash(query) : '',
                    replace: true,
                    resetScroll: false,
                })
            }
        />
    );
}
