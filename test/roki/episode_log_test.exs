defmodule Roki.EpisodeLogTest do
  # The log follows laev's marks: a first watch, a rewatch when a mark is stamped again much
  # later, a play in progress leaving the history alone, and a mark taken off clearing it.
  use Roki.DataCase, async: false

  alias Roki.EpisodeLog

  @uuid "01a16fe0-0000-7000-8000-00000000e10g" |> String.replace("g", "0")

  setup do
    dir = Path.join(System.tmp_dir!(), "roki-elog-#{System.unique_integer([:positive])}")
    prior = Application.get_env(:roki, :laev_dir)
    Application.put_env(:roki, :laev_dir, dir)
    File.mkdir_p!(Roki.Laev.dir(@uuid))
    File.write!(Path.join(Roki.Laev.dir(@uuid), "config"), "")

    on_exit(fn ->
      if prior,
        do: Application.put_env(:roki, :laev_dir, prior),
        else: Application.delete_env(:roki, :laev_dir)

      File.rm_rf(dir)
    end)

    :ok
  end

  defp marks!(positions) do
    File.write!(
      Path.join(Roki.Laev.dir(@uuid), "sync.json"),
      Jason.encode!(%{"positions" => positions})
    )

    EpisodeLog.sync(@uuid)
    EpisodeLog.by_show(@uuid)
  end

  defp seen(at), do: %{"deleted" => false, "data" => "seen", "updated_at" => at}
  @t 1_795_000_000

  test "first watch, a rewatch hours later, a re-play in progress, then taken off" do
    assert %{{"movie", 5} => [%{n: 1, at: @t}]} = marks!(%{"movie-5" => seen(@t)})

    # The same stamp again (another sync): nothing new.
    assert %{{"movie", 5} => [_]} = marks!(%{"movie-5" => seen(@t)})

    # Finished again a day later: a second watch.
    later = @t + 86_400
    assert %{{"movie", 5} => [%{n: 1}, %{n: 2, at: ^later}]} = marks!(%{"movie-5" => seen(later)})

    # Being watched a third time (a play position): the history stays.
    assert %{{"movie", 5} => [_, _]} =
             marks!(%{
               "movie-5" => %{"deleted" => false, "data" => "1234.5", "updated_at" => later + 99}
             })

    # Taken off: every watch of it goes.
    assert marks!(%{"movie-5" => %{"deleted" => true, "data" => "", "updated_at" => later + 200}}) ==
             %{}
  end

  test "a backdated title moves its first watches, and the next sync is not a rewatch" do
    marks!(%{"tv-4335-s1e1" => seen(@t), "tv-4335-s1e2" => seen(@t), "movie-5" => seen(@t)})
    day = ~U[2015-11-08 12:00:01Z]
    EpisodeLog.move_first_watches(@uuid, [{"tv", 4335, day}, {"movie", 5, day}])

    log = marks!(%{"tv-4335-s1e1" => seen(@t), "tv-4335-s1e2" => seen(@t), "movie-5" => seen(@t)})
    assert [%{n: 1, at: a}, %{n: 1, at: b}] = log[{"tv", 4335}]
    assert a == DateTime.to_unix(day) and b == DateTime.to_unix(day)
    assert [%{n: 1}] = log[{"movie", 5}]

    # Watched again for real, a day after the mark: that is a rewatch.
    later = @t + 86_400
    assert [%{n: 1}, %{n: 2, at: ^later}] = marks!(%{"movie-5" => seen(later)})[{"movie", 5}]
  end

  test "an episode played to the end (\"done\") is a watch, like one ticked (\"seen\")" do
    done = %{"deleted" => false, "data" => "done", "updated_at" => @t + 500}
    log = marks!(%{"tv-7-s1e1" => seen(@t), "tv-7-s1e2" => done, "movie-9" => done})

    assert [%{episode: 1, at: @t}, %{episode: 2, at: at2}] =
             Enum.sort_by(log[{"tv", 7}], & &1.episode)

    assert at2 == @t + 500
    assert [%{n: 1, at: at9}] = log[{"movie", 9}]
    assert at9 == @t + 500
  end

  test "a stamp within hours of the last watch is the same watch, and an import's stamp is never a rewatch" do
    marks!(%{"tv-1-s1e1" => seen(@t)})
    assert %{{"tv", 1} => [_]} = marks!(%{"tv-1-s1e1" => seen(@t + 3600)})

    # One second that stamped five titles: an import — logged without a day, and no rewatch.
    import = for i <- 1..5, into: %{}, do: {"movie-#{100 + i}", seen(@t + 10)}
    log = marks!(Map.merge(%{"tv-1-s1e1" => seen(@t + 10)}, import))
    assert [%{at: nil, n: 1}] = log[{"movie", 101}]
    assert [%{n: 1}] = log[{"tv", 1}]
  end
end
