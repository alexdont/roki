defmodule Roki.Watch.Prefetch do
  @moduledoc """
  Getting a release ready before it is asked for. Finding what plays takes seconds — searching,
  then checking releases one against the debrid account — and none of it depends on the person
  having pressed Play yet. So when someone opens a title (or is a little way into an episode),
  the next thing they are likely to play is resolved in the background; pressing Play then finds
  the answer already in their source cache (`Roki.Watch.SourceCache`) and goes straight to
  starting it.

  Once per title per few minutes, only for accounts that are set up and keep a source cache, and
  never anything that would show on screen. A page that is asked to play while a run is still
  in flight joins it (`await/5`) rather than searching and checking all over again beside it —
  pressing Play two seconds into a title page used to do exactly that.
  """

  alias Roki.TTLCache
  alias Roki.Watch.{Resolver, SourceCache}

  @every_s 300
  # A run in flight is registered this long at most (the resolver's own deadlines are shorter).
  @inflight_s 90

  @doc "Resolve `title` (a film, or `season`/`episode` of a series) for this account in the background."
  def warm(uuid, title, season \\ nil, episode \\ nil)

  def warm(uuid, %{} = title, season, episode) when is_binary(uuid) do
    if Roki.Laev.connected?(uuid) and SourceCache.hours(Roki.Laev.web_settings(uuid)) > 0 do
      key = {:warm, uuid, title.type, title.id, season, episode}

      TTLCache.fetch(key, @every_s, fn ->
        {:ok, pid} = Task.start(fn -> run(uuid, title, season, episode) end)
        TTLCache.put(inflight_key(uuid, title, season, episode), @inflight_s, {:ok, pid})
        {:ok, true}
      end)
    end

    :ok
  rescue
    _ -> :ok
  end

  def warm(_uuid, _title, _season, _episode), do: :ok

  @doc """
  Wait, up to `ms`, for a warm run of this title in flight to finish (its answer is then in the
  source cache): `:joined` when there was one, `:none` when there was not. A page asked to play
  calls this first, so one search and one round of checks serve both.
  """
  def await(uuid, %{} = title, season, episode, ms) when is_binary(uuid) do
    case TTLCache.peek(inflight_key(uuid, title, season, episode)) do
      {:ok, pid} when is_pid(pid) ->
        if Process.alive?(pid) do
          ref = Process.monitor(pid)

          receive do
            {:DOWN, ^ref, :process, ^pid, _} -> :joined
          after
            ms ->
              Process.demonitor(ref, [:flush])
              :joined
          end
        else
          :none
        end

      _ ->
        :none
    end
  rescue
    _ -> :none
  end

  def await(_uuid, _title, _season, _episode, _ms), do: :none

  defp inflight_key(uuid, title, season, episode),
    do: {:warming, uuid, title.type, title.id, season, episode}

  # The resolver reports progress to a process; nobody is watching, so it is told to a sink. The
  # quick path (hedged: the first release that plays, the rest left for "Load more"), as Play
  # itself would run it — what is wanted is one release ready, soon.
  defp run(uuid, title, season, episode) do
    sink = spawn(fn -> sink() end)

    try do
      Resolver.run(sink, make_ref(), uuid, title, season, episode, false, :browser, true)
    after
      Process.exit(sink, :kill)
      TTLCache.delete(inflight_key(uuid, title, season, episode))
    end
  end

  defp sink do
    receive do
      _ -> sink()
    end
  end
end
