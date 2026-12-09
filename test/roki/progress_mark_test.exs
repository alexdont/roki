defmodule Roki.ProgressMarkTest do
  # ALEX-196: an episode stays watched through the progress reports after it is finished.
  use Roki.DataCase, async: false

  alias Roki.Watch

  @uuid "01a16aef-0000-7000-8000-0000000001f6"

  setup do
    dir = Path.join(System.tmp_dir!(), "roki-mark-test-#{System.unique_integer([:positive])}")
    prior = Application.get_env(:roki, :laev_dir)
    Application.put_env(:roki, :laev_dir, dir)
    File.mkdir_p!(Roki.Laev.dir(@uuid))

    on_exit(fn ->
      if prior,
        do: Application.put_env(:roki, :laev_dir, prior),
        else: Application.delete_env(:roki, :laev_dir)

      File.rm_rf(dir)
    end)

    :ok
  end

  @ctx %{type: "tv", tmdb_id: 134_667, season: 2, episode: 8, mal_id: 53_913, title: "Show"}

  defp tick(position), do: Watch.record_progress(@uuid, @ctx, position, 1380, false, watched: 5)
  defp word, do: Roki.Laev.run(@uuid, fn -> Watch.mark_word(@ctx) end)

  test "played past 85%, then more reports until Next in the credits: still done" do
    for p <- 1100..1170//5, do: tick(p)
    assert word() == nil
    assert {:finished, true} = tick(1175)
    assert word() == "done"

    for p <- 1180..1325//5, do: assert({:finished, false} = tick(p))
    assert word() == "done"
  end

  test "a hand mark stays a hand mark through a rewatch" do
    Roki.Laev.run(@uuid, fn -> Laev.Position.set_watched(@ctx, true) end)
    for p <- [30, 35, 600, 1200], do: assert({:finished, false} = tick(p))
    assert word() == "seen"
  end
end
