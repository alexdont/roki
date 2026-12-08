defmodule Roki.Kanji do
  @moduledoc """
  What each kanji of a word is: meanings, on'yomi, kun'yomi, stroke count, school grade and
  frequency rank, from KANJIDIC2 (EDRDG, CC BY-SA 4.0 — `priv/data/kanjidic.LICENSE.txt`), kept
  trimmed in `priv/data/kanjidic.json` (10,384 kanji) and read into memory the first time it is
  asked for. For the reader's Japanese layer card (`/dict/kanji?q=`).
  """

  @doc "The kanji of `text`, in order, each once, with what KANJIDIC2 knows of it."
  def breakdown(text) when is_binary(text) do
    table = table()

    text
    |> String.graphemes()
    |> Enum.uniq()
    |> Enum.flat_map(fn ch ->
      case table[ch] do
        nil -> []
        e -> [Map.put(e, "k", ch)]
      end
    end)
  end

  defp table do
    case :persistent_term.get(__MODULE__, nil) do
      nil ->
        t =
          Application.app_dir(:roki, "priv/data/kanjidic.json")
          |> File.read!()
          |> Jason.decode!()
          |> Map.fetch!("kanji")

        :persistent_term.put(__MODULE__, t)
        t

      t ->
        t
    end
  end
end
