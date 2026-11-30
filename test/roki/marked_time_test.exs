defmodule Roki.MarkedTimeTest do
  use ExUnit.Case, async: true
  import Roki.Watch, only: [marked_seconds: 1]

  test "a hand mark puts the unplayed rest of each running time on the day" do
    # Two 24-minute episodes, one already half played in the browser.
    assert marked_seconds([{1440, 0}, {1440, 720}]) == 2160
    # Played through already (a mark after the end): nothing more.
    assert marked_seconds([{1440, 1500}]) == 0
  end

  test "a marking worth more than half a day is history caught up, not today" do
    assert marked_seconds(for _ <- 1..40, do: {1440, 0}) == 0
    assert marked_seconds(for _ <- 1..30, do: {1440, 0}) == 43_200
  end
end
