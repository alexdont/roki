defmodule Roki.Watch.PrefetchTest do
  # Joining a warm run in flight: a page asked to play waits for the title page's run rather than
  # searching and checking again beside it.
  use ExUnit.Case, async: false

  alias Roki.TTLCache
  alias Roki.Watch.Prefetch

  @uuid "01a16fe0-0000-7000-8000-000000000777"
  @title %{type: "movie", id: 603}

  test "a run in flight is joined; with none there is nothing to wait for" do
    assert Prefetch.await(@uuid, @title, nil, nil, 100) == :none

    pid = spawn(fn -> Process.sleep(150) end)
    TTLCache.put({:warming, @uuid, "movie", 603, nil, nil}, 60, {:ok, pid})
    t0 = System.monotonic_time(:millisecond)
    assert Prefetch.await(@uuid, @title, nil, nil, 5_000) == :joined
    assert System.monotonic_time(:millisecond) - t0 >= 100

    # Finished already: nothing to wait for.
    assert Prefetch.await(@uuid, @title, nil, nil, 100) == :none
  end

  test "the wait has a limit" do
    pid = spawn(fn -> Process.sleep(5_000) end)
    TTLCache.put({:warming, @uuid, "movie", 604, nil, nil}, 60, {:ok, pid})
    t0 = System.monotonic_time(:millisecond)
    assert Prefetch.await(@uuid, %{type: "movie", id: 604}, nil, nil, 200) == :joined
    assert System.monotonic_time(:millisecond) - t0 < 1_000
    Process.exit(pid, :kill)
  end

  test "Play's address: the player page itself, or the sources page" do
    assert RokiWeb.TitleLive.play_href(1396, 2, 5, true) == "/watch/tv/1396/2/5"
    assert RokiWeb.TitleLive.play_href(1396, 2, 5, false) == "/sources/tv/1396/2/5?auto=1"
  end
end
