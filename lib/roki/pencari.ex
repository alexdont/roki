defmodule Roki.Pencari do
  @moduledoc """
  PencariMovie as a Stremio addon: an addon manifest link answers
  `<base>/stream/{movie|series}/{imdb}[:season:episode].json` with the files its Telegram
  index holds. Nothing here scrapes — the addon does; this asks, tidies the answer and groups
  it into the same stream shape `Roki.Pengu` and `Roki.Nuvio` use.

  Whose link is used: the account's own (saved in Settings), else the site's own
  (`config :roki, :pencari_url`, from `PENCARI_ADDON_URL`). Neither: PencariMovie is not
  offered. Its links are ordinary public addon addresses — the catalog settings live in the
  path — so nothing secret is kept.

  Two things about this host are worth knowing:

    * Its files are Matroska from Telegram, often HEVC, so a browser rarely decodes them as
      they are. Playback therefore goes through the site's ordinary machinery (`Roki.Watch`):
      `direct` copies a video the browser decodes, laev re-encodes one it does not (when the
      account may), and a stream that still cannot play is offered to an external player.
    * A file is resolved by the addon's origin the first time it is asked for. Until that
      finishes the address answers `503` (`ORIGIN_BUSY`); `warm/2` waits that out before the
      player is handed the link.
  """

  alias Roki.TTLCache

  @ttl 600
  @timeout 45_000
  @max_streams 60
  @field "pencari_addon_url"
  # How a list is grouped: the sharpest picture first.
  @qualities %{"4K" => 0, "1440P" => 1, "1080P" => 2, "720P" => 3, "480P" => 4, "360P" => 5}
  # What plays best: 1080p before 720p before 1440p, and 4K last (a browser copy of it costs more
  # than it shows on a laptop).
  @tiers %{"1080P" => 0, "720P" => 1, "1440P" => 2, "480P" => 3, "360P" => 4, "4K" => 5}

  # ── whose link ─────────────────────────────────────────────────────

  @doc "`{:own, base}`, `{:site, base}` or nil: which addon link this account searches with."
  def account(uuid) when is_binary(uuid) do
    case own_base(uuid) do
      nil -> if(site_base(), do: {:site, site_base()}, else: nil)
      base -> {:own, base}
    end
  end

  def account(_), do: nil

  @doc "Whether PencariMovie can be used by this account at all."
  def configured?(uuid), do: account(uuid) != nil

  @doc "The site's own addon link, as a base (without `/manifest.json`), or nil."
  def site_base do
    case Application.get_env(:roki, :pencari_url) do
      url when is_binary(url) and url != "" -> base_of(url)
      _ -> nil
    end
  end

  defp own_base(uuid) do
    case TTLCache.fetch({:pencari_own, uuid}, 15, fn -> {:ok, read_own(uuid)} end) do
      {:ok, base} -> base
      _ -> nil
    end
  end

  defp read_own(uuid) do
    case PhoenixKit.Users.Auth.get_user(uuid) do
      %{custom_fields: %{@field => url}} when is_binary(url) and url != "" -> base_of(url)
      _ -> nil
    end
  rescue
    _ -> nil
  end

  defp base_of(url),
    do:
      url |> String.trim() |> String.trim_trailing("/manifest.json") |> String.trim_trailing("/")

  @doc """
  Save the addon manifest link pasted in Settings: `{:ok, user}` or `{:error, text}`. The
  manifest must answer and must offer streams, so a random address is refused before it is
  kept.
  """
  def save_url(user, pasted) when is_binary(pasted) do
    url = String.trim(pasted)

    with :ok <- valid_url(url),
         :ok <- check_manifest(url),
         {:ok, user} <-
           PhoenixKit.Users.Auth.update_user_custom_fields(
             user,
             Map.put(user.custom_fields || %{}, @field, url)
           ) do
      TTLCache.delete({:pencari_own, user.uuid})
      Roki.Sources.forget(user.uuid)
      {:ok, user}
    else
      {:error, text} when is_binary(text) -> {:error, text}
      _ -> {:error, "Could not save that link."}
    end
  end

  @doc "Forget the addon link this account saved (the site's own is used again)."
  def remove_url(user) do
    result =
      PhoenixKit.Users.Auth.update_user_custom_fields(
        user,
        Map.delete(user.custom_fields || %{}, @field)
      )

    TTLCache.delete({:pencari_own, user.uuid})
    Roki.Sources.forget(user.uuid)
    result
  end

  defp valid_url(url) do
    case URI.parse(url) do
      %URI{scheme: "https", host: host, path: path}
      when is_binary(host) and host != "" and is_binary(path) ->
        cond do
          not Roki.Nuvio.playable_url?(url) ->
            {:error, "That address is not a public https address."}

          String.ends_with?(path, "/manifest.json") ->
            :ok

          true ->
            {:error, "That is not the manifest link — it should end in /manifest.json."}
        end

      _ ->
        {:error, "Paste the addon's install link (an https address ending in /manifest.json)."}
    end
  end

  defp check_manifest(url) do
    case Req.get(url, receive_timeout: 15_000, retry: false) do
      {:ok, %{status: 200, body: %{} = body}} ->
        resources = body["resources"] || []
        types = body["types"] || []

        cond do
          not Enum.any?(resources, &(is_map(&1) and &1["name"] == "stream")) ->
            {:error, "That manifest has no stream resource, so it cannot play anything."}

          Enum.any?(types, &(&1 in ["movie", "series"])) ->
            :ok

          true ->
            {:error, "That addon offers no films or series."}
        end

      {:ok, %{status: status}} ->
        {:error, "The addon answered #{status} for that link."}

      {:error, _} ->
        {:error, "The addon could not be reached to check the link."}
    end
  end

  @doc "What Settings says about this account's addon: `%{kind: :own | :site | nil, url:, default:}`."
  def status(uuid) do
    case account(uuid) do
      {kind, base} -> %{kind: kind, url: base, default: site_base()}
      nil -> %{kind: nil, url: nil, default: site_base()}
    end
  end

  # ── searching ──────────────────────────────────────────────────────

  @doc """
  `{:ok, [stream]}` for a film (`season`/`episode` nil) or an episode, or `{:error, reason}`.
  `force: true` searches again instead of answering from the ten-minute cache.
  """
  def streams(uuid, imdb_id, season \\ nil, episode \\ nil, opts \\ [])

  def streams(uuid, imdb_id, season, episode, opts) when is_binary(imdb_id) do
    case account(uuid) do
      nil ->
        {:error, :not_configured}

      {_kind, base} ->
        key = {:pencari, :erlang.phash2(base), imdb_id, season, episode}

        if Keyword.get(opts, :force, false), do: TTLCache.delete(key)

        case TTLCache.peek(key) do
          {:ok, cached} ->
            {:ok, cached}

          :miss ->
            case fetch_retry(base, imdb_id, season, episode, 2) do
              # An empty answer is often the addon's index still warming for a title, and
              # caching it hides the streams for ten minutes; ask again next time instead.
              {:ok, [_ | _] = streams} = ok ->
                TTLCache.put(key, @ttl, ok)
                {:ok, streams}

              other ->
                other
            end
        end
    end
  end

  def streams(_, _, _, _, _), do: {:error, :no_imdb_id}

  defp fetch_retry(base, imdb_id, season, episode, tries) do
    case fetch(base, imdb_id, season, episode) do
      {:ok, []} when tries > 1 ->
        Process.sleep(1_500)
        fetch_retry(base, imdb_id, season, episode, tries - 1)

      other ->
        other
    end
  end

  # The suite never touches the live addon: `config :roki, pencari_offline: true` answers with
  # one fixture stream, so a page that searches can be tested end to end.
  @offline_streams [
    %{
      "url" => "https://stream1.example.com/a/Pencari.Test.1080p.mp4",
      "name" => "PencariMovie 1080p",
      "description" =>
        "Pencari.Test.1080p.BluRay.x264.mp4\n💾 1.2 GB • ⚡ Telegram • BluRay\n💬 English",
      "behaviorHints" => %{
        "filename" => "Pencari.Test.1080p.BluRay.x264.mp4",
        "videoSize" => 1_288_490_188
      }
    }
  ]

  defp offline?, do: Application.get_env(:roki, :pencari_offline, false)

  defp fetch(base, imdb_id, season, episode) do
    if offline?() do
      {:ok, parse(@offline_streams)}
    else
      online_fetch(base, imdb_id, season, episode)
    end
  end

  defp online_fetch(base, imdb_id, season, episode) do
    {type, id} =
      if season && episode,
        do: {"series", "#{imdb_id}:#{season}:#{episode}"},
        else: {"movie", imdb_id}

    case Req.get("#{base}/stream/#{type}/#{id}.json", receive_timeout: @timeout, retry: false) do
      {:ok, %{status: 200, body: %{"streams" => list}}} when is_list(list) ->
        {:ok, list |> parse() |> Enum.take(@max_streams)}

      {:ok, %{status: 200}} ->
        {:error, :bad_answer}

      {:ok, %{status: status}} ->
        {:error, {:http, status}}

      {:error, e} ->
        {:error, e}
    end
  end

  # ── normalising an answer ──────────────────────────────────────────

  @doc """
  Normalise the addon's `streams` array: playable https entries only, duplicates by address
  dropped. Banners and notes (an `externalUrl`, no `url`) are left out.
  """
  def parse(list) when is_list(list) do
    list
    |> Enum.filter(&match?(%{"url" => "https://" <> _}, &1))
    |> Enum.filter(&Roki.Nuvio.playable_url?(&1["url"]))
    |> Enum.map(&stream/1)
    |> Enum.reject(&is_nil/1)
    |> Enum.uniq_by(& &1.url)
  end

  def parse(_), do: []

  defp stream(%{"url" => url} = s) do
    hints = if is_map(s["behaviorHints"]), do: s["behaviorHints"], else: %{}
    desc = clean(s["description"])
    name = clean(s["name"])
    filename = clean(hints["filename"])
    text = Enum.join([filename, name, desc], " ")
    quality = quality(text)
    size = hints["videoSize"] || size_hint(desc)

    %{
      id: id(url),
      name: stream_name(filename, name, desc),
      provider: provider(name, quality),
      quality: quality,
      language: language(desc),
      size: human_size(size),
      codec: codec(text),
      label: collapse([desc]),
      url: url,
      kind: kind(url),
      headers: get_in(hints, ["proxyHeaders", "request"]) || %{},
      filename: filename,
      subtitles: subtitles(s["subtitles"]),
      no_seek: String.contains?(String.downcase(desc), "no seek"),
      parts: parts(desc),
      size_bytes: if(is_integer(hints["videoSize"]), do: hints["videoSize"], else: nil)
    }
  end

  defp stream(_), do: nil

  # A short name that outlives the addon's signed paths: the address without its query string.
  defp id(url) do
    uri = URI.parse(url)

    :crypto.hash(:sha256, "#{uri.host}#{uri.path}")
    |> Base.url_encode64(padding: false)
    |> binary_part(0, 16)
  end

  defp stream_name(filename, name, desc) do
    cond do
      filename != "" -> Path.basename(filename)
      name != "" -> name |> String.split("\n") |> List.first() |> clean()
      true -> desc |> String.split(" · ") |> List.first() |> clean()
    end
  end

  # The addon names its groups "PencariMovie 4K", "PencariMovie 1080p": use it as the heading a
  # list is grouped under, and fall back to the quality itself.
  defp provider(name, quality) do
    case name |> to_string() |> String.split("\n") |> List.first() |> clean() do
      "" -> if quality == "", do: "PencariMovie", else: quality
      line -> line
    end
  end

  defp quality(text) do
    case Regex.run(~r/\b(2160p|1440p|1080p|720p|480p|360p|4k)\b/i, text) do
      [_, q] -> normal_quality(q)
      _ -> ""
    end
  end

  defp normal_quality(q) do
    case String.downcase(q) do
      "4k" -> "4K"
      "2160p" -> "4K"
      "1440p" -> "1440P"
      "1080p" -> "1080P"
      "720p" -> "720P"
      "480p" -> "480P"
      "360p" -> "360P"
      _ -> ""
    end
  end

  # The description's own line: "💬 🇮🇳 Hindi", or "🎧 Audio: English".
  defp language(desc) do
    desc
    |> String.split("\n")
    |> Enum.find_value("", fn line ->
      line = String.trim(line)

      cond do
        String.starts_with?(line, "💬") -> line |> String.trim_leading("💬") |> String.trim()
        String.starts_with?(line, "🎧") -> line |> String.replace(~r/^🎧\s*(Audio:\s*)?/, "")
        true -> nil
      end
    end)
  end

  defp size_hint(desc) do
    case Regex.run(~r/([\d.]+\s*(?:GB|MB))/i, desc) do
      [_, size] -> size
      _ -> nil
    end
  end

  @doc false
  def human_size(nil), do: ""

  def human_size(size) when is_number(size) do
    gb = size / 1_073_741_824
    if gb >= 1, do: "#{Float.round(gb, 1)} GB", else: "#{round(size / 1_048_576)} MB"
  end

  def human_size(size) when is_binary(size), do: size
  def human_size(_), do: ""

  defp subtitles(list) when is_list(list) do
    for %{"url" => u} = sub <- list, is_binary(u) do
      %{url: u, lang: sub["lang"]}
    end
    |> Enum.uniq_by(& &1.url)
    |> Enum.take(20)
  end

  defp subtitles(_), do: []

  defp parts(desc) do
    case Regex.run(~r/(\d+)\s+parts joined/i, desc) do
      [_, n] -> String.to_integer(n)
      _ -> nil
    end
  end

  defp codec(text) do
    cond do
      Regex.match?(~r/hevc|x265|h\.?265/i, text) -> :hevc
      Regex.match?(~r/\bav1\b/i, text) -> :av1
      Regex.match?(~r/x264|h\.?264|avc/i, text) -> :h264
      true -> :other
    end
  end

  defp collapse(parts) do
    parts
    |> Enum.reject(&(&1 in [nil, ""]))
    |> Enum.map(&String.replace(&1, ~r/\s+/, " "))
    |> Enum.uniq()
    |> Enum.join(" · ")
  end

  @doc "Remove zero-width and bidi marks from a display string, and trim it."
  def clean(value) when is_binary(value) do
    value
    |> String.replace(~r/[\x{200B}-\x{200F}\x{202A}-\x{202E}\x{2060}-\x{206F}\x{FEFF}]/u, "")
    |> String.replace(~r/[\x00-\x08\x0B\x0C\x0E-\x1F]/, "")
    |> String.trim()
    |> String.slice(0, 500)
  end

  def clean(_), do: ""

  defp kind(url) do
    uri = URI.parse(url)

    if String.contains?(uri.path || "", "m3u8"), do: :hls, else: :file
  end

  # ── choosing and grouping ─────────────────────────────────────────

  @doc """
  The stream to start without asking: one the browser decodes first, then language, then the
  sharpest picture up to 1080p (4K only when nothing else is left), then the file that does
  not warn of a missing seek, then size. `caps` is what the browser said it decodes
  (`Direct.Caps.from_params/1`). `skip` is ids that already failed.
  """
  def best(streams, caps \\ %{}, skip \\ []) do
    streams
    |> Enum.reject(&(&1.id in skip or not decodable?(&1, caps)))
    |> Enum.min_by(&score/1, fn -> nil end)
  end

  defp decodable?(%{codec: :hevc}, caps), do: caps[:hevc] == true
  defp decodable?(%{codec: :av1}, caps), do: caps[:av1] == true
  defp decodable?(_stream, _caps), do: true

  defp score(s) do
    {language_rank(s.language), Map.get(@tiers, s.quality, 6), codec_rank(s.codec),
     if(s.no_seek, do: 1, else: 0), size_gb(s.size), s.url}
  end

  defp codec_rank(:h264), do: 0
  defp codec_rank(:other), do: 1
  defp codec_rank(_), do: 2

  defp language_rank(""), do: 0

  defp language_rank(lang),
    do: if(String.contains?(lang, ["English", "Dual", "Multi"]), do: 0, else: 1)

  defp size_gb(size) do
    case Regex.run(~r/([\d.]+)\s*(GB|MB)/i, size) do
      [_, n, unit] ->
        {v, _} = Float.parse(n)
        if String.upcase(unit) == "MB", do: v / 1024, else: v

      _ ->
        0.0
    end
  end

  @doc "Streams grouped by the addon's own name for them, best quality first."
  def group(streams) do
    streams
    |> Enum.group_by(& &1.provider)
    |> Enum.map(fn {provider, list} ->
      {provider, Enum.sort_by(list, &{Map.get(@qualities, &1.quality, 6), size_gb(&1.size)})}
    end)
    |> Enum.sort_by(fn {provider, [best | _]} ->
      {Map.get(@qualities, best.quality, 6), provider}
    end)
  end

  @doc "The stream called `id` among `streams`, or nil."
  def find(streams, id), do: Enum.find(streams, &(&1.id == id))

  # ── getting a file ready ──────────────────────────────────────────

  @doc """
  Wait until the addon's origin has resolved the file. Until it has, the address answers
  `503 ORIGIN_BUSY` (with a `retry-after`), and on a cold file it sometimes holds the
  connection until it times out; a player handed the link at that moment gives up. `:ok`, or
  `{:error, reason}`. Five seconds between tries unless the answer says otherwise, and a
  minute of them in all.
  """
  def warm(url, tries \\ 8) when is_binary(url) do
    warm_until(url, tries, System.monotonic_time(:millisecond) + 60_000)
  end

  defp warm_until(_url, tries, _deadline) when tries <= 0, do: {:error, :timeout}

  defp warm_until(url, tries, deadline) do
    if System.monotonic_time(:millisecond) > deadline do
      {:error, :timeout}
    else
      case Req.get(url,
             headers: [{"range", "bytes=0-0"}],
             redirect: true,
             retry: false,
             decode_body: false,
             receive_timeout: 25_000,
             into: fn {:data, _}, acc -> {:halt, acc} end
           ) do
        {:ok, %{status: status}} when status in 200..299 ->
          :ok

        {:ok, %{status: 503} = resp} ->
          Process.sleep(retry_after(resp) * 1000)
          warm_until(url, tries - 1, deadline)

        {:ok, %{status: status}} ->
          {:error, {:http, status}}

        # A cold file is sometimes held open until the connection times out; ask again.
        {:error, %Req.TransportError{reason: reason}} when reason in [:timeout, :closed] ->
          Process.sleep(2_000)
          warm_until(url, tries - 1, deadline)

        {:error, reason} ->
          {:error, reason}
      end
    end
  end

  defp retry_after(%{headers: headers}) do
    value =
      case headers do
        %{"retry-after" => [v | _]} -> v
        %{"retry-after" => v} when is_binary(v) -> v
        _ -> nil
      end

    case value && Integer.parse(value) do
      {n, _} when n > 0 and n < 30 -> n
      _ -> 5
    end
  end

  @doc """
  What the file really contains, by ffprobe: `%{video: codec | nil, audio: codec | nil}`.
  The addon's file names are not always the truth — some entries are ZIP archives or audio
  files named `.mp4` — and a probe also says the real codec (an `.mp4` may be HEVC). Kept ten
  minutes per address; `nil` video means there is nothing here to play.
  """
  def probe(url) when is_binary(url) do
    key = {:pencari_probe, :erlang.phash2(url)}

    case TTLCache.fetch(key, @ttl, fn -> {:ok, ffprobe(url)} end) do
      {:ok, info} -> {:ok, info}
      _ -> {:error, :unreachable}
    end
  end

  def probe(_), do: {:error, :unreachable}

  defp ffprobe(url) do
    args = [
      "25",
      "ffprobe",
      "-v",
      "error",
      "-rw_timeout",
      "15000000",
      "-show_entries",
      "stream=index,codec_type,codec_name",
      "-of",
      "json",
      url
    ]

    case System.cmd("timeout", args, stderr_to_stdout: true) do
      {out, 0} ->
        streams =
          case Jason.decode(out) do
            {:ok, %{"streams" => list}} when is_list(list) -> list
            _ -> []
          end

        %{
          video: codec_of(streams, "video"),
          audio: codec_of(streams, "audio")
        }

      _ ->
        %{video: nil, audio: nil}
    end
  rescue
    _ -> %{video: nil, audio: nil}
  end

  defp codec_of(streams, kind) do
    Enum.find_value(streams, fn s ->
      if s["codec_type"] == kind, do: s["codec_name"]
    end)
  end

  @doc "The atom the site's stream shape uses for an ffprobe codec name."
  def codec_atom("h264"), do: :h264
  def codec_atom("hevc"), do: :hevc
  def codec_atom("av1"), do: :av1
  def codec_atom(_), do: :other

  @doc "What to tell the viewer when a search did not work."
  def message(:not_configured),
    do: "PencariMovie is not set up for this account — add its addon link in Settings."

  def message(:no_imdb_id), do: "This title has no IMDb id, which the addon looks titles up by."

  def message({:http, 503}),
    do: "PencariMovie's origin is busy resolving that file. Try again in a moment."

  def message({:http, status}), do: "PencariMovie answered #{status}."
  def message(:timeout), do: "PencariMovie did not answer in time."
  def message(:bad_answer), do: "PencariMovie answered with something that is not a stream list."
  def message(_), do: "PencariMovie could not be reached."
end
