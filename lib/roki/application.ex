defmodule Roki.Application do
  # See https://elixir.hexdocs.pm/Application.html
  # for more information on OTP Applications
  @moduledoc false

  use Application

  @impl true
  def start(_type, _args) do
    Roki.Laev.snapshot_env()
    Roki.Laev.scrub_env()

    # laev's application start takes every logger handler away (it is a terminal app: nothing
    # may write over its screen, see `Laev.Log.install/0`), which left this server logging
    # nothing above debug to its own log — a LiveView that crashed on mount went unrecorded for
    # hours on 2026-11-08. The standard handler is put back here, after laev has started.
    restore_default_logger()

    children = [
      {Finch, [name: Swoosh.Finch]},
      RokiWeb.Telemetry,
      Roki.Repo,
      {DNSCluster, query: Application.get_env(:roki, :dns_cluster_query) || :ignore},
      PhoenixKit.Supervisor,
      # Keeps one client from spending the TMDB quota: per-client / site-wide
      # request budgets, and a short cache in front of them (see Roki.Search).
      {Roki.RateLimit, clean_period: :timer.minutes(10)},
      Roki.TTLCache,
      # Who is in the player this moment, for the Featured page's Activity row.
      Roki.NowWatching,
      # The manga sources' own cache, carried over with them (Roki.Manga.Cache).
      Roki.Manga.Cache,
      # One fetch at a time per source per reader, so a binge does not hammer a site. Both of
      # these are what Roki.Manga.SourceThrottle registers its per-source workers in.
      {Registry, keys: :unique, name: Roki.Manga.SourceThrottle.Registry},
      {DynamicSupervisor, name: Roki.Manga.SourceThrottle.Supervisor, strategy: :one_for_one},
      # Which pictures the media library holds, in memory (see Roki.Images).
      Roki.Images,
      # Where work that can crash (searching other sites) runs, apart from whoever asked for it.
      {Task.Supervisor, name: Roki.TaskSupervisor},
      # Stops video conversions nobody is watching any more.
      {Phoenix.PubSub, name: Roki.PubSub},
      # Conversions that only change the container (the browser decodes the video itself).
      Direct.Supervisor,
      # Removes conversions nobody has fetched for six hours (laev's own sweep waits a day).
      Roki.CacheSweeper,
      # Warms every account's copies (titles, ratings, pictures) on a clock, so pages never have to.
      Roki.Refresher,
      # Tells people when something they saved comes out (new episodes, saved films).
      Roki.Releases,
      # Tells people when a login of theirs stops working or is about to.
      Roki.Health,
      # Tells the site's owner about new accounts and accounts that used up their daily plays.
      Roki.AdminWatch
    ]

    # Oban is not started where it is switched off (`config/test.exs`): its plugins query the
    # repo from a global process, outside the SQL sandbox's owner, and a crash there took the
    # whole application down in the middle of the suite.
    children = children ++ oban_children() ++ [RokiWeb.Endpoint]

    # See https://elixir.hexdocs.pm/Supervisor.html
    # for other strategies and supported options
    opts = [strategy: :one_for_one, name: Roki.Supervisor]
    Supervisor.start_link(children, opts) |> PhoenixKit.boot()
  end

  defp oban_children do
    case Application.get_env(:roki, Oban) do
      config when is_list(config) -> [{Oban, config}]
      _ -> []
    end
  end

  # The handler put back must pass the application's own lines: added with OTP's defaults, or
  # by OTP itself, it comes with `filter_default: :stop` and domain filters that let only OTP and
  # SASL reports through — so every `Logger.info` of roki's (play reports, seek reports, the
  # cache sweeps) and Phoenix's request logs were dropped, while 14,000 supervisor progress
  # reports got in (found 2026-12-06, when a phone's play reports never arrived). Elixir's own
  # setting is `filter_default: :log` with the remote-group-leader filter alone.
  defp restore_default_logger do
    if :default in :logger.get_handler_ids() do
      :logger.remove_handler_filter(:default, :domain)
      :logger.remove_handler_filter(:default, :no_domain)
      :logger.set_handler_config(:default, :filter_default, :log)
    else
      :logger.add_handler(:default, :logger_std_h, %{
        config: %{type: :standard_io},
        formatter: Logger.default_formatter(),
        filter_default: :log,
        filters: [remote_gl: {&:logger_filters.remote_gl/2, :stop}]
      })
    end

    :ok
  rescue
    _ -> :ok
  end

  # Tell Phoenix to update the endpoint configuration
  # whenever the application is updated.
  @impl true
  def config_change(changed, _new, removed) do
    RokiWeb.Endpoint.config_change(changed, removed)
    :ok
  end
end
