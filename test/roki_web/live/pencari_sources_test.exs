defmodule RokiWeb.PencariSourcesTest do
  @moduledoc """
  The addon is a fourth kind of source, so the sources page must start *its* search when the
  title arrives — not the torrent pipeline's. It once fell through to `begin/2`, which left the
  Pencari panel spinning for ever.
  """
  use RokiWeb.ConnCase

  import Phoenix.LiveViewTest

  alias Roki.Titles

  @id 987_654

  setup %{conn: conn} do
    prior = Application.get_env(:roki, :pencari_url)
    Application.put_env(:roki, :pencari_url, "https://stream1.example.com/abc/manifest.json")

    on_exit(fn ->
      if prior,
        do: Application.put_env(:roki, :pencari_url, prior),
        else: Application.delete_env(:roki, :pencari_url)
    end)

    {:ok, user} =
      PhoenixKit.Users.Auth.register_user(%{
        "email" => "pencari-sources@example.com",
        "password" => "a-long-enough-password-123",
        "username" => "pencarisources"
      })

    :ok =
      Titles.put(%{
        type: "movie",
        id: @id,
        title: "Pencari Test",
        year: "2026",
        imdb_id: "tt0133093",
        overview: "",
        poster_path: nil,
        budget: 0,
        revenue: 0,
        status: "Released",
        date: "2026-01-01",
        genres: [],
        runtime: 100
      })

    token = PhoenixKit.Users.Auth.generate_user_session_token(user, [])
    {:ok, conn: Plug.Test.init_test_session(conn, %{user_token: token}), user: user}
  end

  test "choosing the addon searches it and lists its streams", %{conn: conn} do
    {:ok, view, _html} = live(conn, "/sources/movie/#{@id}?src=pencari")
    render_async(view, 5_000)
    html = render_async(view, 5_000)

    assert html =~ "1 streams found."
    assert html =~ "PencariMovie 1080p"
    assert html =~ "Pencari.Test.1080p.BluRay.x264.mp4"
    assert has_element?(view, ~s{a[href*="pc="]})
    refute html =~ "Pick a release."
  end
end
