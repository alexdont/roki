defmodule Roki.Manga.Rawkuma do
  @moduledoc """
  Rawkuma (rawkuma.net): raw Japanese manga — the reader's Japanese source.

  * Search: the site's WordPress API, `/wp-json/wp/v2/manga?search=&orderby=relevance` (its own
    search page is a 404 when fetched; by date, "spy x family" did not find Spy x Family), covers
    from the embedded featured media.
  * A title: its page's schema.org block (name, Japanese synopsis, cover, author, illustrator,
    genres, status, year) and its chapter list (`data-chapter-number`, the link, a `<time>`).
  * A chapter: chapter links carry a site id after the number (`chapter-101.3.441837`), so the
    number → id map is kept from the title's page (`Roki.Manga.Cache`, ten minutes) and the
    chapter page's `cdn.rawkuma.com/…/<n>.<ext>` pictures are its pages, in number order. The CDN
    wants a referer (`Roki.Manga.Sources` allowlist).
  """
  @base "https://rawkuma.net"
  @ttl :timer.minutes(10)

  def search(query) do
    url =
      "#{@base}/wp-json/wp/v2/manga?" <>
        URI.encode_query(%{
          "search" => query,
          "per_page" => 24,
          "orderby" => "relevance",
          "_embed" => "wp:featuredmedia"
        })

    case Req.get(url, headers: headers(), retry: false, receive_timeout: 20_000) do
      {:ok, %{status: 200, body: list}} when is_list(list) ->
        {:ok,
         list
         |> Enum.map(fn m ->
           %{
             title: decode(get_in(m, ["title", "rendered"]) || ""),
             slug: m["slug"],
             cover_url: cover(m)
           }
         end)
         |> Enum.reject(&(is_nil(&1.slug) or &1.slug == ""))}

      {:ok, %{status: status}} ->
        {:error, "HTTP #{status}"}

      {:error, reason} ->
        {:error, reason}
    end
  end

  defp cover(m) do
    case get_in(m, ["_embedded", "wp:featuredmedia"]) do
      [%{} = media | _] ->
        get_in(media, ["media_details", "sizes", "medium", "source_url"]) || media["source_url"]

      _ ->
        nil
    end
  end

  def get_manga(slug) do
    with {:ok, html} <- fetch_series(slug) do
      {:ok, parse_manga(html, slug)}
    end
  end

  def get_chapter_images(slug, chapter) do
    with {:ok, ids} <- chapter_ids(slug),
         {:ok, id} <- Map.fetch(ids, to_string(chapter)) |> ok_or(:not_found),
         {:ok, %{status: 200, body: html}} <-
           Req.get("#{@base}/manga/#{slug}/chapter-#{chapter}.#{id}/",
             headers: headers(),
             retry: false,
             receive_timeout: 20_000
           ) do
      urls =
        Regex.scan(~r{https://cdn\.rawkuma\.com/[^"'\s)<>]+?/(\d+)\.(?:jpe?g|webp|png)}, html)
        |> Enum.uniq_by(&hd/1)
        |> Enum.sort_by(fn [_, n] -> String.to_integer(n) end)
        |> Enum.map(&hd/1)

      if urls == [], do: {:error, "no pages found"}, else: {:ok, urls}
    else
      {:ok, %{status: status}} -> {:error, "HTTP #{status}"}
      {:error, :not_found} -> {:error, "chapter #{chapter} not found"}
      {:error, reason} -> {:error, reason}
    end
  end

  defp ok_or({:ok, v}, _), do: {:ok, v}
  defp ok_or(:error, why), do: {:error, why}

  # number → site id, from the title's page
  defp chapter_ids(slug) do
    case Roki.Manga.Cache.fetch({:rawkuma_chapters, slug}, @ttl, fn ->
           case fetch_series(slug) do
             {:ok, html} -> chapters(html) |> Map.new(fn c -> {c.number, c.id} end)
             _ -> nil
           end
         end) do
      %{} = ids when map_size(ids) > 0 -> {:ok, ids}
      _ -> {:error, "could not read the chapter list"}
    end
  end

  defp fetch_series(slug) do
    case Req.get("#{@base}/manga/#{slug}/",
           headers: headers(),
           retry: false,
           receive_timeout: 20_000
         ) do
      {:ok, %{status: 200, body: html}} when is_binary(html) -> {:ok, html}
      {:ok, %{status: status}} -> {:error, "HTTP #{status}"}
      {:error, reason} -> {:error, reason}
    end
  end

  defp parse_manga(html, slug) do
    ld = series_ld(html)
    chs = chapters(html)

    Roki.Manga.Cache.fetch({:rawkuma_chapters, slug}, @ttl, fn ->
      Map.new(chs, &{&1.number, &1.id})
    end)

    numbers =
      chs
      |> Enum.sort_by(&number_key(&1.number))
      |> Enum.map(& &1.number)
      |> Enum.uniq()

    %{
      title: decode(ld["name"] || slug),
      cover_url: get_in(ld, ["image", "url"]),
      alt_titles: ld["alternateName"],
      status: ld["creativeWorkStatus"],
      reading_direction: "Manga",
      reading_mode: "paged",
      written_by: get_in(ld, ["author", "name"]),
      illustrated_by: get_in(ld, ["illustrator", "name"]),
      year: ld["datePublished"],
      genres: List.wrap(ld["genre"]),
      synopsis: decode(ld["description"] || ""),
      chapters: numbers,
      chapter_dates:
        for(
          %{date: <<day::binary-size(10), _::binary>>} = c <- chs,
          into: %{},
          do: {c.number, day}
        )
    }
  end

  defp series_ld(html) do
    Regex.scan(~r{<script type="application/ld\+json"[^>]*>(.*?)</script>}s, html)
    |> Enum.find_value(%{}, fn [_, json] ->
      case Jason.decode(json) do
        {:ok, %{"@type" => types} = d} -> if "ComicSeries" in List.wrap(types), do: d
        _ -> nil
      end
    end)
  end

  # every chapter on the title's page: its number, the site's id, its date
  defp chapters(html) do
    html
    |> Floki.parse_document!()
    |> Floki.find("div[data-chapter-number]")
    |> Enum.flat_map(fn el ->
      number = el |> Floki.attribute("data-chapter-number") |> List.first()
      href = el |> Floki.find("a") |> Floki.attribute("href") |> List.first() || ""
      date = el |> Floki.find("time") |> Floki.attribute("datetime") |> List.first()

      case Regex.run(~r{/chapter-(.+)\.(\d+)/?$}, href) do
        [_, n, id] when is_binary(number) ->
          [%{number: number, id: id, date: date, slug_number: n}]

        _ ->
          []
      end
    end)
  end

  defp number_key(n) do
    case Float.parse(n) do
      {f, _} -> f
      :error -> 0.0
    end
  end

  defp decode(s) when is_binary(s) do
    s
    |> String.replace(~r/<[^>]+>/, "")
    |> String.replace(["&#8211;", "&ndash;"], "–")
    |> String.replace(["&#8217;", "&#8216;"], "'")
    |> String.replace(["&#8220;", "&#8221;"], "\"")
    |> String.replace("&hellip;", "…")
    |> String.replace(~r/&#(\d+);/, fn m ->
      <<String.to_integer(String.slice(m, 2..-2//1))::utf8>>
    end)
    |> String.replace("&amp;", "&")
    |> String.trim()
  end

  defp decode(_), do: ""

  defp headers, do: Guise.headers("#{@base}/")
end
