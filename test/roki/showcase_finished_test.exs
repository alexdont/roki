defmodule Roki.ShowcaseFinishedTest do
  use ExUnit.Case, async: true
  import Roki.Showcase, only: [finished_something?: 1]

  test "a film is on the profile only when finished" do
    assert finished_something?(%{type: "movie", status: "finished"})
    refute finished_something?(%{type: "movie", status: "progress", note: nil})
    refute finished_something?(%{type: "movie", status: "progress", range: nil})
  end

  test "a show is on the profile once an episode of it was finished" do
    assert finished_something?(%{type: "tv", status: "up_to_date"})
    assert finished_something?(%{type: "tv", status: "progress", note: "8/39 episodes watched"})
    assert finished_something?(%{type: "tv", status: "on_hold", note: "1/3 seasons watched"})
    assert finished_something?(%{type: "tv", status: "progress", range: "S1 E1–4"})
    assert finished_something?(%{type: "mal", status: "progress", note: "7/23 episodes"})
    refute finished_something?(%{type: "tv", status: "progress", note: "0/10 episodes watched"})
    refute finished_something?(%{type: "tv", status: "progress", note: nil})
  end
end
