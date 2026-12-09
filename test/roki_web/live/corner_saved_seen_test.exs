defmodule RokiWeb.CornerSavedSeenTest do
  # The corner's Saved tab greys what was already watched as it is drawn, not only on hover.
  use ExUnit.Case, async: true
  import Phoenix.LiveViewTest

  test "a watched saved title is greyed, an unwatched one is not" do
    items = [
      %{type: "movie", id: 1, title: "Seen it", poster: "/p1.jpg", seen: true},
      %{type: "movie", id: 2, title: "Not yet", poster: "/p2.jpg", seen: false}
    ]

    html =
      render_component(&RokiWeb.UserHomeLive.fold/1,
        id: "saved",
        items: items,
        cols: "grid-cols-4",
        unsave: true
      )

    [seen, unseen] = String.split(html, "<li", trim: true) |> Enum.filter(&(&1 =~ "<img"))
    assert seen =~ "grayscale"
    refute unseen =~ "grayscale"
  end
end
