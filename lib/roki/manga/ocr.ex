defmodule Roki.Manga.Ocr do
  @moduledoc """
  The text on a manga page, read by the OCR worker on 127.0.0.1:4790 (`/root/ocr/server.py`:
  mokuro's comic-text-detector for the boxes, manga-ocr for the text; CPU, ~1–4 s a page).

  `read/1` takes the page's picture as bytes and answers mokuro's page result (blocks with their
  box, `vertical`, `font_size`, `lines`). Results are kept by the picture's SHA-256 under
  `$TMPDIR/manga-ocr` (the cache dataset), so a page is read once whoever asks — the reader's
  Japanese layer and the OCR lab share them. The picture itself is written only for the read
  (the worker takes a path under /tmp/lab-ocr) and removed after.

  The worker is not supervised (the image has no service for it): when it does not answer, it is
  started with `/root/ocr/restart.sh` — at most once a minute — and `{:error, :starting}` tells
  the caller to ask again shortly; the models load in ~5–15 s.
  """
  require Logger

  @worker "http://127.0.0.1:4790"
  @picture_dir "/tmp/lab-ocr"
  @old_cache "/tmp/lab-ocr"

  defp cache_dir, do: Path.join(System.tmp_dir!(), "manga-ocr")

  @spec read(binary) :: {:ok, String.t(), :kept | :read} | {:error, term}
  def read(picture) when is_binary(picture) and byte_size(picture) > 0 do
    sha = :crypto.hash(:sha256, picture) |> Base.encode16(case: :lower)
    kept = Path.join(cache_dir(), sha <> ".json")

    case File.read(kept) do
      {:ok, json} ->
        {:ok, json, :kept}

      _ ->
        case File.read(Path.join(@old_cache, sha <> ".json")) do
          {:ok, json} -> keep(kept, json) && {:ok, json, :kept}
          _ -> run(picture, sha, kept)
        end
    end
  end

  def read(_), do: {:error, :empty}

  defp run(picture, sha, kept) do
    File.mkdir_p!(@picture_dir)
    path = Path.join(@picture_dir, sha <> ".jpeg")
    File.write!(path, picture)
    t0 = System.monotonic_time(:millisecond)

    result =
      Req.post(@worker <> "/ocr", json: %{path: path}, retry: false, receive_timeout: 180_000)

    File.rm(path)

    case result do
      {:ok, %{status: 200, body: %{} = page}} ->
        json =
          page |> Map.put("total_ms", System.monotonic_time(:millisecond) - t0) |> Jason.encode!()

        keep(kept, json)
        {:ok, json, :read}

      {:ok, %{status: status, body: body}} ->
        {:error, {:worker, status, body}}

      {:error, %{reason: :econnrefused}} ->
        start_worker()
        {:error, :starting}

      {:error, reason} ->
        {:error, reason}
    end
  end

  defp keep(file, json) do
    File.mkdir_p(Path.dirname(file))
    File.write(file, json)
    true
  end

  @doc "Start the worker if it is not running (at most once a minute)."
  def start_worker do
    now = System.monotonic_time(:second)
    last = :persistent_term.get({__MODULE__, :started}, -1000)

    if now - last >= 60 do
      :persistent_term.put({__MODULE__, :started}, now)
      Logger.info("manga OCR: the worker is down, starting it")
      Task.start(fn -> System.cmd("/root/ocr/restart.sh", [], stderr_to_stdout: true) end)
    end

    :ok
  end
end
