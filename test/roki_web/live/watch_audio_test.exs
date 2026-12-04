defmodule RokiWeb.WatchAudioTest do
  # The player's "Other languages" pick: a release with that audio, and study mode only when it
  # was already on (it is turned on from the title page alone).
  use RokiWeb.ConnCase, async: false

  import Phoenix.LiveViewTest

  setup %{conn: conn} do
    dir = Path.join(System.tmp_dir!(), "roki-audio-#{System.unique_integer([:positive])}")
    prior = Application.get_env(:roki, :laev_dir)
    Application.put_env(:roki, :laev_dir, dir)

    on_exit(fn ->
      if prior,
        do: Application.put_env(:roki, :laev_dir, prior),
        else: Application.delete_env(:roki, :laev_dir)

      File.rm_rf(dir)
    end)

    {:ok, user} =
      PhoenixKit.Users.Auth.register_user(%{
        "email" => "audio-test@example.com",
        "password" => "a-long-enough-password-123",
        "username" => "audiotest"
      })

    token = PhoenixKit.Users.Auth.generate_user_session_token(user, [])
    {:ok, conn: Plug.Test.init_test_session(conn, %{user_token: token}), user: user}
  end

  test "outside study mode a language is only the audio asked for", %{conn: conn} do
    {:ok, view, _html} = live(conn, "/watch/movie/603")
    render_hook(view, "audio_lang", %{"lang" => "en"})
    assert_redirect(view, "/watch/movie/603?audio=en")
  end

  test "an episode keeps its place, and the audio goes on with it", %{conn: conn} do
    {:ok, view, _html} = live(conn, "/watch/tv/1396/2/5")
    render_hook(view, "audio_lang", %{"lang" => "fr"})
    assert_redirect(view, "/watch/tv/1396/2/5?audio=fr")
  end

  test "in study mode the language studied changes and it stays study mode", %{
    conn: conn,
    user: user
  } do
    Roki.Study.put(user.uuid, "movie", 603, "ja", "ja")
    {:ok, view, _html} = live(conn, "/watch/movie/603?study=1")
    render_hook(view, "audio_lang", %{"lang" => "ko"})
    assert_redirect(view, "/watch/movie/603?study=1")
    assert %{"lang" => "ko"} = Roki.Study.get(user.uuid, "movie", 603)
  end

  test "nonsense for a language is no choice", %{conn: conn} do
    assert {:ok, _view, _html} = live(conn, "/watch/movie/603?audio=../../x")
  end
end
