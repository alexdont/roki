defmodule Roki.ProfileNumbers do
  @moduledoc """
  The profile's numbers as they were last worked out — titles watched and by kind, the rating
  bars, the countries, the hours — kept per person so the page opens with them at once (in its
  first paint, before the live connection) and puts the fresh ones in when they come (ALEX-188).
  They may be a little behind for that moment: counting after a mark waits for the history's
  copy (3.6 s on the owner's account), the hours for laev's stats (2 s cold).

  One `roki_kept` row per piece (kind `profile_numbers`, key `<uuid>:<piece>`), each written by
  the load that worked it out — so loads that finish together never overwrite each other — as
  Erlang terms (the rating bars are keyed by floats, which JSON would turn into strings).
  """
  alias Roki.Repo

  @kind "profile_numbers"
  @pieces ~w(counts ratings countries hours)a

  @doc "What was kept for this person: `%{counts:, ratings:, countries:, hours:}`, each or not."
  def get(uuid) when is_binary(uuid) do
    keys = Enum.map(@pieces, &key(uuid, &1))

    %{rows: rows} =
      Repo.query!("select key, data from roki_kept where kind = $1 and key = any($2)", [
        @kind,
        keys
      ])

    for [k, data] <- rows, piece = piece_of(uuid, k), value = decode(data), into: %{} do
      {piece, value}
    end
  rescue
    _ -> %{}
  end

  def get(_), do: %{}

  @doc "Keep one piece (`:counts`, `:ratings`, `:countries`, `:hours`); returns `value`."
  def put(uuid, piece, value) when is_binary(uuid) and piece in @pieces do
    Roki.Kept.put(@kind, key(uuid, piece), %{
      "etf" => Base.encode64(:erlang.term_to_binary(value))
    })

    value
  rescue
    _ -> value
  end

  def put(_uuid, _piece, value), do: value

  defp key(uuid, piece), do: "#{uuid}:#{piece}"

  defp piece_of(uuid, k) do
    Enum.find(@pieces, &(key(uuid, &1) == k))
  end

  defp decode(data) do
    data = if is_binary(data), do: Jason.decode!(data), else: data

    case data do
      %{"etf" => b64} -> b64 |> Base.decode64!() |> :erlang.binary_to_term([:safe])
      _ -> nil
    end
  rescue
    _ -> nil
  end
end
