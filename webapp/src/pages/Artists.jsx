import { useInfiniteQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { artistOverviewQueryClient, libraryCatalogQueryKey } from "../api/artistOverviewQuery";
import { getArtistPage } from "../api/musicdeck";
import ArtistAvatar from "../components/ArtistAvatar";
import LibraryBrowseControls from "../components/LibraryBrowseControls";
import { EmptyState, ErrorState, LoadingState } from "../components/ui/PageState";
import { useAuth } from "../context/AuthContext";

const PAGE_SIZE = 100;
const artistSorts = { az: "A-Z", za: "Z-A", most: "Most albums", fewest: "Fewest albums" };

function Artists() {
  const accountId = useAuth()?.session?.id;
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState("az");
  useEffect(() => {
    const timer = setTimeout(() => setQuery(search.trim()), 180);
    return () => clearTimeout(timer);
  }, [search]);

  const queryKey = [...libraryCatalogQueryKey(accountId), "artist-page", query, sort];
  const catalog = useInfiniteQuery({
    queryKey,
    initialPageParam: { offset: 0 },
    ...(accountId == null && { staleTime: 0, gcTime: 0 }),
    queryFn: async ({ pageParam, signal }) => {
      const { offset, revision } = pageParam;
      const result = await getArtistPage({ offset, limit: PAGE_SIZE, query, sort, signal });
      if (!Number.isSafeInteger(result.total) || result.total < 0 || !result.revision ||
          result.items.length !== Math.min(PAGE_SIZE, Math.max(0, result.total - offset))) {
        throw new Error("Could not load this artist page.");
      }
      if (revision !== undefined && result.revision !== revision) {
        throw new Error("The artist list changed. Reload to see the latest results.");
      }
      return result;
    },
    getNextPageParam: (last, _pages, { offset }) => {
      const next = offset + last.items.length;
      return next < last.total ? { offset: next, revision: last.revision } : undefined;
    },
  }, artistOverviewQueryClient);
  const total = catalog.data?.pages[0]?.total;
  const artists = catalog.data?.pages.flatMap(page => page.items) ?? [];

  return <section className="library-section">
    <div className="library-section-header">
      <h2>Artists</h2>
      {total !== undefined && <span>{total} {total === 1 ? "artist" : "artists"}</span>}
      <LibraryBrowseControls label="artists" query={search} sort={sort} sortChoices={artistSorts} keepSearchOpen
        onQueryChange={value => setSearch(Array.from(value).slice(0, 200).join(""))} onSortChange={setSort} />
    </div>
    {catalog.isPending && <LoadingState>Loading artists...</LoadingState>}
    {catalog.error && <ErrorState>{catalog.error.message || "Could not load artists."}{" "}
      <button type="button" onClick={() => artistOverviewQueryClient.resetQueries({ queryKey, exact: true })}>Retry</button>
    </ErrorState>}
    {total !== undefined && <>
      {total === 0 && <EmptyState>{query ? "No artists match your search." : "No artists yet."}</EmptyState>}
      <div className="artist-grid">
        {artists.map(artist => <Link key={artist.id} to={`/artist/${artist.id}`} className="artist group">
          <ArtistAvatar artist={artist} className="artist-cover" allowAlbumTileFallback enableMusicBrainzFallback deferUntilVisible />
          <div className="artist-name">{artist.name}</div>
        </Link>)}
      </div>
      {catalog.hasNextPage && !catalog.error && <button type="button" className="folder-sort-trigger artist-grid-more"
        disabled={catalog.isFetching} onClick={() => catalog.fetchNextPage()}>
        {catalog.isFetchingNextPage ? "Loading more artists..." : "Show more artists"}
      </button>}
    </>}
  </section>;
}

export default Artists;
