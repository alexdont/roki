defmodule RokiWeb.LabController do
  @moduledoc """
  The player lab (`/lab/player.html`): an experiment in the browser doing everything — pulling
  the release itself, demuxing it, and putting it into a form its own media engine plays, with
  the server doing nothing (or, for a host that forbids cross-origin reads, relaying bytes and
  nothing more). For the site's owner only; nothing here is part of the site yet.
  """
  use RokiWeb, :controller

  @samples %{"h264" => "test-h264.mkv", "eac3" => "test-eac3.mkv", "vp9" => "test-vp9.mkv"}
  @sample_dir "/tmp/lab"
  # Hosts the relay will read from: the debrid services' download servers, nothing else (it is
  # not an open proxy).
  @hosts ~w(real-debrid.com tb-cdn.io torbox.app)

  @doc "A test file made with ffmpeg, served with byte ranges as a debrid host would."
  def sample(conn, %{"name" => name}) do
    # The three made ones by their short names; any other `.mkv` the operator put in the lab's
    # directory (pieces of real releases) by its file name.
    file = @samples[name] || (Regex.match?(~r/^[a-z0-9._-]+$/i, name) and "#{name}.mkv")

    # Any signed-in account: these are 30 s test films, and the owner's phone is signed in as
    # another of their accounts than the one holding the site's keys (every button gave 403).
    with :ok <- signed_in(conn),
         true <-
           (is_binary(file) and File.exists?(Path.join(@sample_dir, file))) ||
             {:error, :not_found} do
      Fmp4.RangeFile.send(conn, Path.join(@sample_dir, file), "video/x-matroska")
    else
      {:error, :forbidden} -> send_resp(conn, 403, "sign in first")
      _ -> send_resp(conn, 404, "no such sample")
    end
  end

  @doc """
  Bytes of a release, as they are, with the browser's `Range` passed through: for a host that
  sends no CORS headers (Real-Debrid), so the browser can still read it directly. No decoding,
  no buffering beyond a chunk; the server's part is its bandwidth.
  """
  def bytes(conn, %{"u" => url}) do
    with :ok <- owner(conn), true <- allowed?(url) || {:error, :host} do
      range = get_req_header(conn, "range")
      headers = for v <- range, do: {"range", v}
      Process.put(:lab_conn, nil)

      try do
        resp =
          Req.get!(url,
            headers: headers,
            retry: false,
            redirect: true,
            decode_body: false,
            compressed: false,
            receive_timeout: 60_000,
            into: fn {:data, data}, {req, resp} ->
              c = Process.get(:lab_conn) || open(conn, resp)

              case Plug.Conn.chunk(c, data) do
                {:ok, c} ->
                  Process.put(:lab_conn, c)
                  {:cont, {req, resp}}

                {:error, _} ->
                  {:halt, {req, resp}}
              end
            end
          )

        Process.get(:lab_conn) || open(conn, resp)
      rescue
        e ->
          if Process.get(:lab_conn),
            do: Process.get(:lab_conn),
            else: send_resp(conn, 502, "upstream: #{Exception.message(e)}")
      end
    else
      {:error, :forbidden} -> send_resp(conn, 403, "owner only")
      {:error, :host} -> send_resp(conn, 400, "not a debrid host")
    end
  end

  def bytes(conn, _params), do: send_resp(conn, 400, "u= missing")

  @doc "The automatic run's report from a device, kept (`roki_kept`, kind `lab-report`) to be read here."
  def report(conn, params) do
    # Any signed-in account (the lab's run-all posts from the owner's phone, signed in as another
    # of their accounts); the report says who sent it. Reading them back stays the owner's.
    with :ok <- signed_in(conn) do
      id =
        "#{System.os_time(:second)}-#{:crypto.strong_rand_bytes(3) |> Base.encode16(case: :lower)}"

      user = conn.assigns[:phoenix_kit_current_user]

      Roki.Kept.put(
        "lab-report",
        id,
        params
        |> Map.take(~w(at ua platform width height managedMediaSource caps results kind))
        |> Map.put("by", user.username || user.email)
      )

      json(conn, %{id: id})
    else
      _ -> send_resp(conn, 403, "sign in first")
    end
  end

  @doc "Real releases to run (fresh debrid links put in `/tmp/lab/links.json` by the operator)."
  def links(conn, _params) do
    with :ok <- owner(conn) do
      case File.read(Path.join(@sample_dir, "links.json")) do
        {:ok, json} -> conn |> put_resp_content_type("application/json") |> send_resp(200, json)
        _ -> json(conn, [])
      end
    else
      _ -> send_resp(conn, 403, "owner only")
    end
  end

  @doc "The last reports, newest first."
  def reports(conn, params) do
    with :ok <- owner(conn) do
      n = min(String.to_integer(params["n"] || "5"), 50)

      rows =
        Roki.Repo.query!(
          "select key, data, fetched_at from roki_kept where kind = 'lab-report' order by fetched_at desc limit $1",
          [n]
        ).rows
        |> Enum.map(fn [key, data, at] ->
          %{id: key, at: at, report: if(is_binary(data), do: Jason.decode!(data), else: data)}
        end)

      json(conn, rows)
    else
      _ -> send_resp(conn, 403, "owner only")
    end
  end

  # The upstream answer's status and the headers a player needs, then chunks.
  defp open(conn, resp) do
    conn
    |> copy_header(resp, "content-type", "video/x-matroska")
    |> copy_header(resp, "content-length")
    |> copy_header(resp, "content-range")
    |> copy_header(resp, "accept-ranges", "bytes")
    |> put_resp_header("cache-control", "private, no-store")
    |> send_chunked(resp.status)
  end

  defp copy_header(conn, resp, name, default \\ nil) do
    case resp.headers[name] do
      [v | _] -> put_resp_header(conn, name, v)
      _ when is_binary(default) -> put_resp_header(conn, name, default)
      _ -> conn
    end
  end

  defp allowed?(url) do
    case URI.parse(url) do
      %URI{scheme: "https", host: host} when is_binary(host) ->
        Enum.any?(@hosts, &(host == &1 or String.ends_with?(host, "." <> &1)))

      _ ->
        false
    end
  end

  # ── the manga OCR lab (ALEX-183) ───────────────────────────────────────────────────────────
  # A raw manga page from rawkuma, read on request: the chapter's page pictures are listed from
  # its HTML (`cdn.rawkuma.com/.../<n>.jpeg`), one picture is passed through here (the CDN wants a
  # referer and sends no CORS), and `manga_ocr` hands the picture to the OCR worker on
  # 127.0.0.1:4790 (`/root/ocr/server.py`: comic-text-detector + manga-ocr through mokuro) — the
  # boxes, lines and text come back and are kept by the picture's hash under /tmp/lab-ocr, never
  # the picture itself for longer than the read. Signed-in accounts only.
  @ua "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36"
  @rawkuma_hosts ~w(rawkuma.net www.rawkuma.net cdn.rawkuma.com)
  @ocr_dir "/tmp/lab-ocr"
  @ocr_worker "http://127.0.0.1:4790"

  def manga_chapter(conn, %{"u" => url}) do
    with :ok <- signed_in(conn),
         true <- rawkuma?(url) || {:error, :host},
         {:ok, %{status: 200, body: html}} <-
           Req.get(url, headers: [{"user-agent", @ua}], retry: false, receive_timeout: 20_000) do
      pages =
        Regex.scan(~r{https://cdn\.rawkuma\.com/[^"'\s)]+?/(\d+)\.(?:jpe?g|webp|png)}, html)
        |> Enum.uniq_by(&hd/1)
        |> Enum.sort_by(fn [_, n] -> String.to_integer(n) end)
        |> Enum.map(&hd/1)

      title =
        case Regex.run(~r|<title>([^<]*)</title>|, html) do
          [_, t] ->
            t
            |> String.replace(["&#8211;", "&ndash;"], "–")
            |> String.replace("&amp;", "&")
            |> String.replace(~r/\s*[-–]\s*Rawkuma.*$/u, "")
            |> String.trim()

          _ ->
            nil
        end

      json(conn, %{pages: pages, title: title})
    else
      {:error, :forbidden} -> send_resp(conn, 403, "sign in first")
      {:error, :host} -> send_resp(conn, 400, "a rawkuma.net chapter address only")
      _ -> send_resp(conn, 502, "could not read the chapter page")
    end
  end

  def manga_chapter(conn, _params), do: send_resp(conn, 400, "u= missing")

  def manga_img(conn, %{"u" => url}) do
    with :ok <- signed_in(conn),
         true <- rawkuma?(url) || {:error, :host},
         {:ok, %{status: 200, body: body} = resp} <- fetch_page_image(url) do
      conn
      |> put_resp_content_type(List.first(resp.headers["content-type"] || ["image/jpeg"]), nil)
      |> put_resp_header("cache-control", "private, max-age=3600")
      |> send_resp(200, body)
    else
      {:error, :forbidden} -> send_resp(conn, 403, "sign in first")
      {:error, :host} -> send_resp(conn, 400, "a rawkuma picture only")
      _ -> send_resp(conn, 502, "could not fetch the picture")
    end
  end

  def manga_img(conn, _params), do: send_resp(conn, 400, "u= missing")

  def manga_ocr(conn, %{"u" => url}) do
    with :ok <- signed_in(conn),
         true <- rawkuma?(url) || {:error, :host},
         {:ok, %{status: 200, body: body}} <- fetch_page_image(url) do
      sha = :crypto.hash(:sha256, body) |> Base.encode16(case: :lower)
      File.mkdir_p!(@ocr_dir)
      kept = Path.join(@ocr_dir, sha <> ".json")

      case File.read(kept) do
        {:ok, json} ->
          kept = json |> Jason.decode!() |> Map.put("kept", true) |> Jason.encode!()
          conn |> put_resp_content_type("application/json") |> send_resp(200, kept)

        _ ->
          picture = Path.join(@ocr_dir, sha <> ".jpeg")
          File.write!(picture, body)
          t0 = System.monotonic_time(:millisecond)

          result =
            Req.post(@ocr_worker <> "/ocr",
              json: %{path: picture},
              retry: false,
              receive_timeout: 180_000
            )

          File.rm(picture)

          case result do
            {:ok, %{status: 200, body: %{} = page}} ->
              page = Map.put(page, "total_ms", System.monotonic_time(:millisecond) - t0)
              json = Jason.encode!(page)
              File.write(kept, json)
              conn |> put_resp_content_type("application/json") |> send_resp(200, json)

            {:ok, %{status: status, body: body}} ->
              send_resp(conn, 502, "the OCR worker answered #{status}: #{inspect(body)}")

            {:error, reason} ->
              send_resp(
                conn,
                503,
                "the OCR worker is not running (#{inspect(reason)}) — start it: /root/ocr/venv/bin/python /root/ocr/server.py"
              )
          end
      end
    else
      {:error, :forbidden} -> send_resp(conn, 403, "sign in first")
      {:error, :host} -> send_resp(conn, 400, "a rawkuma picture only")
      _ -> send_resp(conn, 502, "could not fetch the picture")
    end
  end

  def manga_ocr(conn, _params), do: send_resp(conn, 400, "u= missing")

  # ── The panel bench ──────────────────────────────────────────────────────────────────────
  # Pages are `<name>.img` (the picture as fetched) + `<name>.rgba` (the browser's decoded pixels:
  # u32 w, u32 h, RGBA — what the benchmark reads) under the bench directory, which sits on the
  # /root bind mount so it survives a recreate; `pages.json` there says where each came from.
  # The truths (the panels drawn by hand) are test data and go into the repo, test/panels/truth/.
  # Signed-in accounts (the owner labels from a phone signed in as another account too).

  @name_re ~r/^[a-z0-9][a-z0-9_.-]{0,79}$/

  defp bench_dir, do: Application.get_env(:roki, :panel_bench, "/root/panel-bench")
  defp bench_pages, do: Path.join(bench_dir(), "pages")
  defp truth_dir, do: Path.join(File.cwd!(), "test/panels/truth")

  # Two sets of pages: "bench" (the test pages: <name>.img in pages/, truths in test/panels/truth)
  # and "review" (training pages fetched for round 3, drafted by roki's model and checked by the
  # owner: pictures as fetched in review/, labels in test/panels/review — never mixed with the
  # test set's). `?set=review` picks the second.
  defp set_of(params), do: if(params["set"] == "review", do: :review, else: :bench)
  defp truth_dir(:bench), do: truth_dir()
  defp truth_dir(:review), do: Path.join(File.cwd!(), "test/panels/review")

  defp page_file(:bench, name), do: Path.join(bench_pages(), name <> ".img")

  defp page_file(:review, name) do
    Enum.find_value(~w(jpg jpeg png webp), fn ext ->
      f = Path.join([bench_dir(), "review", name <> "." <> ext])
      if File.regular?(f), do: f
    end) || Path.join([bench_dir(), "review", name <> ".jpg"])
  end

  defp page_names(:bench) do
    bench_pages()
    |> File.ls!()
    |> Enum.filter(&String.ends_with?(&1, ".img"))
    |> Enum.map(&String.replace_suffix(&1, ".img", ""))
  end

  defp page_names(:review) do
    case File.ls(Path.join(bench_dir(), "review")) do
      {:ok, files} ->
        for f <- files, Path.extname(f) in ~w(.jpg .jpeg .png .webp), do: Path.rootname(f)

      _ ->
        []
    end
  end

  # the drafts for the review set, worked out on the server (roki's model, chiqui7, the rules)
  defp review_drafts do
    case File.read(Path.join(bench_dir(), "review-drafts.json")) do
      {:ok, json} -> Jason.decode!(json)
      _ -> %{}
    end
  end

  defp manifest do
    case File.read(Path.join(bench_dir(), "pages.json")) do
      {:ok, json} -> Jason.decode!(json)
      _ -> %{}
    end
  end

  def panel_pages(conn, params) do
    set = set_of(params)

    with :ok <- signed_in(conn) do
      counts =
        case File.read(Path.join(File.cwd!(), "test/panels/truth.json")) do
          {:ok, json} -> Jason.decode!(json)
          _ -> %{}
        end

      known = manifest()
      drafts = if set == :review, do: review_drafts(), else: %{}

      pages =
        page_names(set)
        |> Enum.sort_by(&sort_key/1)
        |> Enum.map(fn name ->
          truth =
            case File.read(Path.join(truth_dir(set), name <> ".json")) do
              {:ok, json} -> Jason.decode!(json)
              _ -> nil
            end

          %{
            name: name,
            count: counts[name],
            labelled: truth != nil,
            panels: truth && length(truth["panels"] || []),
            tags: (truth && truth["tags"]) || [],
            src: get_in(known, [name, "src"]),
            status: truth && truth["status"],
            draft: get_in(drafts, [name, "roki"]),
            agree: get_in(drafts, [name, "agree"]),
            counts: get_in(drafts, [name, "n"])
          }
        end)

      json(conn, %{pages: pages, set: set})
    else
      _ -> send_resp(conn, 403, "sign in first")
    end
  end

  # kenja_3 < kenja_10 (the page number read as a number)
  defp sort_key(name) do
    case Regex.run(~r/^(.*?)(\d+)$/, name) do
      [_, base, n] -> {base, String.to_integer(n)}
      _ -> {name, 0}
    end
  end

  def panel_img(conn, %{"name" => name} = params) do
    path = page_file(set_of(params), name)

    with :ok <- signed_in(conn),
         true <- Regex.match?(@name_re, name) || {:error, :name},
         {:ok, body} <- File.read(path) do
      type =
        case body do
          <<0x89, "PNG", _::binary>> -> "image/png"
          <<"RIFF", _::32, "WEBP", _::binary>> -> "image/webp"
          _ -> "image/jpeg"
        end

      conn
      |> put_resp_content_type(type, nil)
      |> put_resp_header("cache-control", "private, max-age=86400")
      |> send_resp(200, body)
    else
      {:error, :forbidden} -> send_resp(conn, 403, "sign in first")
      _ -> send_resp(conn, 404, "no such page")
    end
  end

  def panel_truth(conn, %{"name" => name} = params) do
    with :ok <- signed_in(conn),
         true <- Regex.match?(@name_re, name) || {:error, :name},
         {:ok, json} <- File.read(Path.join(truth_dir(set_of(params)), name <> ".json")) do
      conn |> put_resp_content_type("application/json") |> send_resp(200, json)
    else
      {:error, :forbidden} -> send_resp(conn, 403, "sign in first")
      _ -> send_resp(conn, 404, "not labelled yet")
    end
  end

  def panel_truth_save(conn, %{"name" => name} = params) do
    set = set_of(params)

    with :ok <- signed_in(conn),
         true <- Regex.match?(@name_re, name) || {:error, :name},
         true <- File.exists?(page_file(set, name)) || {:error, :name},
         {:ok, truth} <- clean_truth(params) do
      File.mkdir_p!(truth_dir(set))
      user = conn.assigns.phoenix_kit_current_user

      truth =
        Map.merge(truth, %{
          "by" => user.username || user.email,
          "at" => DateTime.utc_now() |> DateTime.truncate(:second)
        })

      File.write!(Path.join(truth_dir(set), name <> ".json"), encode_truth(truth))
      json(conn, %{ok: true, panels: length(truth["panels"])})
    else
      {:error, :forbidden} -> send_resp(conn, 403, "sign in first")
      {:error, :name} -> send_resp(conn, 400, "no such page")
      {:error, why} -> send_resp(conn, 400, why)
    end
  end

  defp clean_truth(%{"w" => w, "h" => h, "panels" => panels} = params)
       when is_number(w) and is_number(h) and w > 0 and h > 0 and is_list(panels) do
    point = fn
      [x, y] when is_number(x) and is_number(y) -> {:ok, [round(x), round(y)]}
      _ -> :error
    end

    cleaned =
      Enum.map(panels, fn
        %{"pts" => pts} when is_list(pts) and length(pts) >= 3 ->
          pts = Enum.map(pts, point)

          if Enum.all?(pts, &match?({:ok, _}, &1)),
            do: {:ok, %{"pts" => Enum.map(pts, &elem(&1, 1))}},
            else: :error

        _ ->
          :error
      end)

    tags = for t <- List.wrap(params["tags"]), is_binary(t), t =~ ~r/^[a-z0-9-]{1,24}$/, do: t
    note = if is_binary(params["note"]), do: String.slice(params["note"], 0, 500), else: nil
    status = if params["status"] in ~w(accepted fixed rejected), do: params["status"]

    if Enum.all?(cleaned, &match?({:ok, _}, &1)) do
      {:ok,
       %{
         "w" => round(w),
         "h" => round(h),
         "panels" => Enum.map(cleaned, &elem(&1, 1)),
         "tags" => tags
       }
       |> then(&if(note && note != "", do: Map.put(&1, "note", note), else: &1))
       |> then(&if(status, do: Map.put(&1, "status", status), else: &1))}
    else
      {:error, "a panel needs three points or more, each [x, y]"}
    end
  end

  defp clean_truth(_), do: {:error, "w, h and panels wanted"}

  # one panel a line, so a diff of a truth file reads panel by panel
  defp encode_truth(truth) do
    panels = Enum.map_join(truth["panels"], ",\n", fn p -> "    " <> Jason.encode!(p) end)

    rest =
      truth
      |> Map.delete("panels")
      |> Enum.sort()
      |> Enum.map_join(",\n", fn {k, v} -> "  #{Jason.encode!(k)}: #{Jason.encode!(v)}" end)

    "{\n" <> rest <> ",\n  \"panels\": [\n" <> panels <> "\n  ]\n}\n"
  end

  # A page of the OCR lab joins the bench: the picture from the page cache, the browser's decoded
  # pixels from the request body (the detector in the browser reads those, and a JPEG decodes a
  # little differently elsewhere), and where it came from in pages.json.
  def panel_add(conn, %{"u" => url, "name" => name}) do
    with :ok <- signed_in(conn),
         true <- Regex.match?(@name_re, name) || {:error, :name},
         true <- rawkuma?(url) || {:error, :host},
         {:ok, rgba, conn} <- read_all(conn, []),
         <<w::little-32, h::little-32, px::binary>> <- rgba,
         true <- (w > 0 and h > 0 and byte_size(px) == w * h * 4) || {:error, :pixels},
         {:ok, %{status: 200, body: picture}} <- fetch_page_image(url),
         :ok <- not_in_bench(picture, name) do
      File.mkdir_p!(bench_pages())
      exists = File.exists?(Path.join(bench_pages(), name <> ".img"))
      File.write!(Path.join(bench_pages(), name <> ".img"), picture)
      File.write!(Path.join(bench_pages(), name <> ".rgba"), rgba)
      user = conn.assigns.phoenix_kit_current_user

      known =
        Map.put(manifest(), name, %{
          "src" => url,
          "w" => w,
          "h" => h,
          "added" => DateTime.utc_now() |> DateTime.truncate(:second),
          "by" => user.username || user.email
        })

      File.write!(Path.join(bench_dir(), "pages.json"), Jason.encode!(known, pretty: true))
      json(conn, %{ok: true, name: name, replaced: exists})
    else
      {:error, :forbidden} ->
        send_resp(conn, 403, "sign in first")

      {:error, :name} ->
        send_resp(conn, 400, "a name of letters, digits, - _ . only")

      {:error, :host} ->
        send_resp(conn, 400, "a rawkuma picture only")

      {:error, :pixels} ->
        send_resp(conn, 400, "the pixels do not match their size")

      {:error, {:same, other}} ->
        send_resp(conn, 409, "this picture is already in the bench as #{other}")

      _ ->
        send_resp(conn, 502, "could not add the page")
    end
  end

  def panel_add(conn, _params), do: send_resp(conn, 400, "u= and name= wanted")

  # A panel model for the lab's in-browser detector (dev_docs/panel-detection-plan.md, phase 3):
  # kept under the bench's models/ on the bind mount, not in the repo — its licence is unsettled
  # (see the README there) — and given to signed-in accounts only.
  # The training bundle (test/panels/train/README.md) for the owner's own machine — training
  # happens there, not on this server. Owner only.
  def panel_bundle(conn, _params) do
    path = "/root/panel-eval/panel-train.tar.gz"

    with :ok <- owner(conn), true <- File.regular?(path) || {:error, :missing} do
      conn
      |> put_resp_content_type("application/gzip", nil)
      |> put_resp_header("content-disposition", ~s(attachment; filename="panel-train.tar.gz"))
      |> send_file(200, path)
    else
      {:error, :forbidden} ->
        send_resp(conn, 403, "owner only")

      _ ->
        send_resp(conn, 404, "no bundle — build it with sh /root/panel-eval/train/mac_bundle.sh")
    end
  end

  # A file back from the owner's training machine (a checkpoint, a score file) into
  # /root/panel-eval/incoming/ — the raw request body, so a checkpoint is not held to the
  # multipart limit. Owner only.
  def panel_upload(conn, %{"name" => name}) do
    with :ok <- owner(conn),
         true <- Regex.match?(~r/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/, name) || {:error, :name},
         {:ok, body, conn} <- read_all(conn, []),
         true <- byte_size(body) > 0 || {:error, :empty} do
      dir = "/root/panel-eval/incoming"
      File.mkdir_p!(dir)
      File.write!(Path.join(dir, name), body)
      json(conn, %{ok: true, name: name, bytes: byte_size(body)})
    else
      {:error, :forbidden} -> send_resp(conn, 403, "owner only")
      {:error, :name} -> send_resp(conn, 400, "a file name of letters, digits, - _ . only")
      _ -> send_resp(conn, 400, "nothing received")
    end
  end

  def panel_upload(conn, _params), do: send_resp(conn, 400, "name= wanted")

  def panel_model(conn, %{"file" => file}) do
    path = Path.join([bench_dir(), "models", file])

    with :ok <- signed_in(conn),
         true <- Regex.match?(~r/^[a-z0-9][a-z0-9_.-]{0,79}\.onnx$/, file) || {:error, :name},
         true <- File.regular?(path) || {:error, :name} do
      conn
      |> put_resp_content_type("application/octet-stream", nil)
      |> put_resp_header("cache-control", "private, max-age=604800")
      |> send_file(200, path)
    else
      {:error, :forbidden} -> send_resp(conn, 403, "sign in first")
      _ -> send_resp(conn, 404, "no such model")
    end
  end

  # the same picture under another name would count twice and could sit in both splits
  defp not_in_bench(picture, name) do
    sha = :crypto.hash(:sha256, picture)

    case File.ls(bench_pages()) do
      {:ok, files} ->
        files
        |> Enum.filter(&(String.ends_with?(&1, ".img") and &1 != name <> ".img"))
        |> Enum.find(fn f ->
          :crypto.hash(:sha256, File.read!(Path.join(bench_pages(), f))) == sha
        end)
        |> case do
          nil -> :ok
          f -> {:error, {:same, String.replace_suffix(f, ".img", "")}}
        end

      _ ->
        :ok
    end
  end

  defp read_all(conn, acc) do
    case Plug.Conn.read_body(conn, length: 64_000_000, read_length: 1_000_000) do
      {:ok, chunk, conn} -> {:ok, IO.iodata_to_binary([acc, chunk]), conn}
      {:more, chunk, conn} -> read_all(conn, [acc, chunk])
      other -> other
    end
  end

  defp rawkuma?(url) when is_binary(url) do
    case URI.parse(url) do
      %URI{scheme: "https", host: host} when host in @rawkuma_hosts -> true
      _ -> false
    end
  end

  defp rawkuma?(_), do: false

  # A page's picture is fetched from the site once and kept on disk by its address (the `cache`
  # dataset, under TMPDIR), so the lab's picture, Detect and any later look at the same page cost
  # the site nothing more — the owner asked not to pull the same pages over and over.
  @pages_dir Path.join(System.tmp_dir!(), "lab-pages")

  defp fetch_page_image(url) do
    key = :crypto.hash(:sha256, url) |> Base.encode16(case: :lower)
    bin = Path.join(@pages_dir, key <> ".bin")
    type = Path.join(@pages_dir, key <> ".type")

    with {:ok, body} <- File.read(bin), {:ok, ct} <- File.read(type) do
      {:ok, %{status: 200, body: body, headers: %{"content-type" => [ct]}}}
    else
      _ ->
        case Req.get(url,
               headers: [{"user-agent", @ua}, {"referer", "https://rawkuma.net/"}],
               retry: false,
               receive_timeout: 30_000,
               decode_body: false
             ) do
          {:ok, %{status: 200, body: body} = resp} = ok when byte_size(body) > 0 ->
            File.mkdir_p(@pages_dir)
            File.write(bin, body)
            File.write(type, List.first(resp.headers["content-type"] || ["image/jpeg"]))
            ok

          other ->
            other
        end
    end
  end

  defp signed_in(conn) do
    if conn.assigns[:phoenix_kit_current_user], do: :ok, else: {:error, :forbidden}
  end

  defp owner(conn) do
    user = conn.assigns[:phoenix_kit_current_user]
    owner = Roki.Media.owner_uuid()
    if user && owner && user.uuid == owner, do: :ok, else: {:error, :forbidden}
  end
end
