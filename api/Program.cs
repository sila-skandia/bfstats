using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using api.PlayerTracking;
using api.StatsCollectors;
using api.Caching;
using api.Services;
using api.Gamification.Services;
using api.Services.BackgroundJobs;
using Serilog;
using Serilog.Enrichers.Span;
using Microsoft.Extensions.Logging;
using StackExchange.Redis;
using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.IdentityModel.Tokens;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using api.Auth;
using api.Utils;
using NodaTime;
using NodaTime.Serialization.SystemTextJson;
using OpenTelemetry.Trace;
using OpenTelemetry.Resources;
using OpenTelemetry.Metrics;
using api.Telemetry;
using OpenTelemetry.Exporter;
using System.Diagnostics;
using Microsoft.AspNetCore.ResponseCompression;
using System.IO.Compression;
using api.Data.Migrations;
using api.Players;
using api.Servers;
using api.AI;
using System.Threading.RateLimiting;

// Make legacy code pages (cp1251/cp1252) available on Linux. Used by PlayerNameDecoder
// to recover Cyrillic names that arrive via the BFlist API as cp1252-decoded mojibake.
Encoding.RegisterProvider(CodePagesEncodingProvider.Instance);

// Configure telemetry endpoints
// Build a minimal config to read user-secrets before the full builder is created
var earlyConfig = new ConfigurationBuilder()
    .AddEnvironmentVariables()
    .AddUserSecrets<Program>(optional: true)
    .Build();

var seqUrl = earlyConfig["SEQ_URL"] ?? Environment.GetEnvironmentVariable("SEQ_URL");
// OTLP endpoint for trace export. Must include the full path for HttpProtobuf protocol.
// The OpenTelemetry SDK does NOT auto-append /v1/traces when opt.Endpoint is set explicitly.
//
// Examples:
//   Seq (local):  http://localhost:5341/ingest/otlp/v1/traces  (docker-compose: host 5341 → container 80)
//   Seq (prod):   http://seq-service.seq:5341/ingest/otlp/v1/traces
//   Tempo:        http://localhost:4318/v1/traces              (docker-compose: tempo:4318)
//
// When OTLP_ENDPOINT is not set, traces are sent to Seq if SEQ_URL is available,
// otherwise to the local Tempo instance.
var otlpEndpoint = earlyConfig["OTLP_ENDPOINT"]
    ?? Environment.GetEnvironmentVariable("OTLP_ENDPOINT")
    ?? (!string.IsNullOrEmpty(seqUrl) ? $"{seqUrl.TrimEnd('/')}/ingest/otlp/v1/traces" : "http://localhost:4318/v1/traces");

// OTLP endpoint for metric export. Deliberately derived from SEQ_URL rather than
// OTLP_ENDPOINT — traces may be pointed at Tempo, but metrics only have a home in Seq
// (which needs SEQ_FEATURES_ENABLED=IngestOtlpMetrics to accept them). Null when there
// is no Seq to export to, in which case the metrics exporter is not registered at all.
var otlpMetricsEndpoint = earlyConfig["OTLP_METRICS_ENDPOINT"]
    ?? Environment.GetEnvironmentVariable("OTLP_METRICS_ENDPOINT")
    ?? (!string.IsNullOrEmpty(seqUrl) ? $"{seqUrl.TrimEnd('/')}/ingest/otlp/v1/metrics" : null);
var serviceName = "api";
var environment = Environment.GetEnvironmentVariable("ASPNETCORE_ENVIRONMENT") ?? "Development";
var samplingRatioEnv = Environment.GetEnvironmentVariable("TRACE_SAMPLING_RATIO");
var samplingRatio = double.TryParse(samplingRatioEnv, out var ratio) && ratio is >= 0.0 and <= 1.0 ? ratio : 1.0;

var loggerConfig = new LoggerConfiguration()
    .MinimumLevel.Debug()
    // Suppress most Microsoft and System framework logs — only show warnings and above
    .MinimumLevel.Override("Microsoft", Serilog.Events.LogEventLevel.Warning)
    .MinimumLevel.Override("System", Serilog.Events.LogEventLevel.Warning)
    // Allow ASP.NET Core request/response logging (HTTP requests hitting the API)
    .MinimumLevel.Override("Microsoft.AspNetCore", Serilog.Events.LogEventLevel.Information)
    // Suppress specific noisy namespaces while keeping request logs
    .MinimumLevel.Override("Microsoft.AspNetCore.Routing.EndpointMiddleware", Serilog.Events.LogEventLevel.Warning)
    .MinimumLevel.Override("Microsoft.AspNetCore.Mvc.Infrastructure", Serilog.Events.LogEventLevel.Warning)
    // Enable EF Core SQL statement logging
    .MinimumLevel.Override("Microsoft.EntityFrameworkCore.Database.Command", Serilog.Events.LogEventLevel.Information)
    // Filter to suppress EF Core SQL logs during bulk/background operations.
    // EF command logs do not always carry LogContext properties, so we also inspect Activity tags.
    .Filter.ByExcluding(logEvent =>
    {
        if (!logEvent.Properties.TryGetValue("SourceContext", out var sourceContextValue))
        {
            return false;
        }

        var sourceContext = sourceContextValue.ToString();
        var isEfCoreCommandLog =
            sourceContext.Contains("Microsoft.EntityFrameworkCore.Database.Command") ||
            sourceContext.Contains("Microsoft.EntityFrameworkCore.Infrastructure");

        if (!isEfCoreCommandLog)
        {
            return false;
        }

        if (BulkOperationContext.IsActive)
        {
            return true;
        }

        // Fast path: explicit Serilog property pushed via LogContext.
        if (logEvent.Properties.TryGetValue("bulk_operation", out var bulkOperationValue) &&
            bulkOperationValue.ToString().Trim('"').Equals("true", StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }

        // Fallback: check current Activity tag chain for background/bulk markers.
        var activity = Activity.Current;
        while (activity != null)
        {
            if (activity.Tags.Any(tag =>
                (tag.Key == "bulk_operation" && tag.Value == "true") ||
                tag.Key == "StatsCollection.Cycle" ||
                tag.Key == "Gamification.Processing" ||
                tag.Key == "AggregateCalculation.Cycle" ||
                tag.Key == "RankingCalculation.Cycle"))
            {
                return true;
            }

            activity = activity.Parent;
        }

        return false;
    })
    // Filter out OTLP trace export HTTP requests
    .Filter.ByExcluding(logEvent =>
    {
        if (logEvent.MessageTemplate.Text?.Contains("Sending HTTP request") == true &&
            logEvent.MessageTemplate.Text?.Contains("http://tempo.monitoring:4318/v1/traces") == true)
        {
            return true; // Exclude this log
        }
        return false; // Include this log
    })
    .Enrich.WithProperty("service.name", serviceName)
    .Enrich.WithProperty("service.version", "1.0.0")
    .Enrich.WithProperty("deployment.environment", environment)
    .Enrich.WithProperty("host.name", Environment.MachineName)
    .Enrich.FromLogContext()
    .Enrich.WithMachineName()
    .Enrich.WithEnvironmentUserName()
    .Enrich.WithSpan()
    .Enrich.With<UserAgentEnricher>()
    .Enrich.With<RequestEnricher>()
    .WriteTo.Console(
        outputTemplate: "[{Timestamp:yyyy-MM-dd HH:mm:ss.fff} {Level:u3}] [{SourceContext}] {Message:lj} {Properties:j}{NewLine}{Exception}");

if (!string.IsNullOrEmpty(seqUrl))
{
    loggerConfig.WriteTo.Seq(seqUrl);
}

Log.Logger = loggerConfig.CreateLogger();

try
{
    Log.Information("Starting up api application");
    var loggingBackend = !string.IsNullOrEmpty(seqUrl) ? "Seq" : "Console only";
    Log.Information("Telemetry backend: {Backend}, Traces: OTLP ({OtlpEndpoint})", loggingBackend, otlpEndpoint);

    var builder = WebApplication.CreateBuilder(args);
    // The always-admin email is configuration (a secret in production), never in the repo.
    api.Authorization.AppRoles.Configure(builder.Configuration["Auth:AdminEmail"]);

    // Use the static Log.Logger configured earlier (with Seq + Console)
    builder.Host.UseSerilog();

    // Configure logging filters to suppress EF Core SQL logs during background operations
    builder.Logging.AddFilter((category, level) =>
    {
        // Suppress EF Core Database.Command logs when inside a bulk operation (background service)
        if (category != null && (category.Contains("Microsoft.EntityFrameworkCore.Database.Command") || category.Contains("Microsoft.EntityFrameworkCore.Infrastructure")))
        {
            if (BulkOperationContext.IsActive)
            {
                return false;
            }

            // Check if we're currently in a bulk operation by examining the current Activity
            var activity = System.Diagnostics.Activity.Current;
            while (activity != null)
            {
                if (activity.Tags.Any(tag =>
                    (tag.Key == "bulk_operation" && tag.Value == "true") ||
                    tag.Key == "StatsCollection.Cycle" ||
                    tag.Key == "Gamification.Processing" ||
                    tag.Key == "AggregateCalculation.Cycle" ||
                    tag.Key == "RankingCalculation.Cycle"))
                {
                    return false; // Suppress this log
                }
                activity = activity.Parent;
            }
        }
        return true; // Allow all other logs
    });

    // Configure OpenTelemetry
    builder.Services.AddOpenTelemetry()
        .ConfigureResource(resource => resource
            .AddService(serviceName: serviceName, serviceVersion: "1.0.0")
            .AddAttributes(new Dictionary<string, object>
            {
                ["deployment.environment"] = environment,
                ["host.name"] = Environment.MachineName
            }))
        .WithMetrics(metrics =>
            {
                // Add built-in ASP.NET Core meters
                metrics.AddMeter("Microsoft.AspNetCore.Hosting");
                metrics.AddMeter("Microsoft.AspNetCore.Server.Kestrel");
                metrics.AddMeter("System.Net.Http");

                // Add runtime instrumentation for GC, thread pool, etc.
                metrics.AddRuntimeInstrumentation();

                // Add custom background job meters for correlation analysis
                metrics.AddMeter("BackgroundJobs");

                // Process CPU/memory heartbeat (see ProcessHealthReporter)
                metrics.AddMeter(ProcessHealthReporter.MeterName);

                metrics.AddPrometheusExporter();

                if (!string.IsNullOrEmpty(otlpMetricsEndpoint))
                {
                    metrics.AddOtlpExporter((exporter, reader) =>
                    {
                        exporter.Endpoint = new Uri(otlpMetricsEndpoint);
                        exporter.Protocol = OtlpExportProtocol.HttpProtobuf;
                        reader.PeriodicExportingMetricReaderOptions.ExportIntervalMilliseconds = 30_000;
                    });
                }
            })
        .WithTracing(tracing =>
            {
                // Configure sampling based on TRACE_SAMPLING_RATIO environment variable
                if (samplingRatio < 1.0)
                {
                    tracing.SetSampler(new TraceIdRatioBasedSampler(samplingRatio));
                    Log.Information("Trace sampling enabled: {SamplingRatio:P0}", samplingRatio);
                }

                tracing.AddAspNetCoreInstrumentation(options =>
                {
                    // Don't trace health checks and metrics endpoints
                    options.Filter = httpContext =>
                    {
                        var path = httpContext.Request.Path.Value?.ToLower() ?? "";
                        return !path.Contains("/health") && !path.Contains("/metrics") && !path.Contains("/swagger");
                    };
                    options.RecordException = true;
                });
                tracing.AddHttpClientInstrumentation(options =>
                {
                    // BFList 404s a single-server lookup when the host moved or went
                    // offline. That is expected; leaving the client span as ERROR pages
                    // the Seq Exceptions signal (@Exception is not null) on every banner refresh.
                    options.EnrichWithHttpResponseMessage = (activity, response) =>
                    {
                        if (response.StatusCode != System.Net.HttpStatusCode.NotFound)
                        {
                            return;
                        }

                        var host = response.RequestMessage?.RequestUri?.Host;
                        if (string.Equals(host, "api.bflist.io", StringComparison.OrdinalIgnoreCase))
                        {
                            activity.SetStatus(ActivityStatusCode.Unset);
                        }
                    };
                    // Only trace HTTP calls from API requests, not background services
                    options.FilterHttpRequestMessage = (httpRequestMessage) =>
                    {
                        if (BulkOperationContext.IsActive)
                        {
                            return false;
                        }

                        var activity = System.Diagnostics.Activity.Current;
                        while (activity != null)
                        {
                            // Skip tracing if we're in a background service operation
                            if (activity.Tags.Any(tag =>
                                (tag.Key == "bulk_operation" && tag.Value == "true") ||
                                tag.Key == "StatsCollection.Cycle" ||
                                tag.Key == "Gamification.Processing" ||
                                tag.Key == "AggregateCalculation.Cycle" ||
                                tag.Key == "RankingCalculation.Cycle"))
                            {
                                return false;
                            }
                            activity = activity.Parent;
                        }
                        return true;
                    };
                });

                // Enable EF Core and SqlClient instrumentation for SQL query visibility
                tracing.AddEntityFrameworkCoreInstrumentation(options =>
                {
                    options.Filter = (commandName, command) =>
                    {
                        if (BulkOperationContext.IsActive)
                        {
                            return false;
                        }

                        var activity = System.Diagnostics.Activity.Current;
                        while (activity != null)
                        {
                            // Skip tracing if we're in a background service operation (identified by bulk_operation tag or specific activity names)
                            if (activity.Tags.Any(tag =>
                                (tag.Key == "bulk_operation" && tag.Value == "true") ||
                                tag.Key == "StatsCollection.Cycle" ||
                                tag.Key == "Gamification.Processing" ||
                                tag.Key == "AggregateCalculation.Cycle" ||
                                tag.Key == "RankingCalculation.Cycle"))
                            {
                                return false;
                            }
                            activity = activity.Parent;
                        }
                        return true;
                    };
                });

                tracing.AddSqlClientInstrumentation(options =>
                {
                    options.Filter = (command) =>
                    {
                        if (BulkOperationContext.IsActive)
                        {
                            return false;
                        }

                        var activity = System.Diagnostics.Activity.Current;
                        while (activity != null)
                        {
                            if (activity.Tags.Any(tag =>
                                (tag.Key == "bulk_operation" && tag.Value == "true") ||
                                tag.Key == "StatsCollection.Cycle" ||
                                tag.Key == "Gamification.Processing" ||
                                tag.Key == "AggregateCalculation.Cycle" ||
                                tag.Key == "RankingCalculation.Cycle"))
                            {
                                return false;
                            }
                            activity = activity.Parent;
                        }
                        return true;
                    };
                });

                tracing.AddOtlpExporter(opt =>
                {
                    opt.Endpoint = new Uri(otlpEndpoint);
                    opt.Protocol = OtlpExportProtocol.HttpProtobuf;
                });

                // Explicitly register only the activity sources we want to trace.
                // NOTE: Do NOT use a wildcard like "api.*" — it would
                // match background-service sources (StatsCollection, Gamification) that
                // we intentionally exclude to reduce telemetry overhead.
                tracing.AddSource(ActivitySources.PlayerStats.Name);
                tracing.AddSource(ActivitySources.Database.Name);
                tracing.AddSource(ActivitySources.BfListApi.Name);
                tracing.AddSource(ActivitySources.Cache.Name);
                tracing.AddSource(ActivitySources.RankingCalculation.Name);
                tracing.AddSource(ActivitySources.AggregateCalculation.Name);
                tracing.AddSource(ActivitySources.SqliteAnalytics.Name);
                tracing.AddSource(ActivitySources.Backfill.Name);
                tracing.AddSource(ActivitySources.AIChat.Name);
                // StatsCollection cycles are traced so slow/skipped cycles (which blank
                // out live player counts) are visible in Seq.
                tracing.AddSource(ActivitySources.StatsCollection.Name);
                // Wrapped crunch jobs run infrequently (daily/on-demand) over a small,
                // whitelisted set of servers/players, so full DB-level span detail is kept
                // (no bulk_operation tag) to make profiling individual queries possible.
                tracing.AddSource(ActivitySources.Wrapped.Name);
                // Background service sources intentionally excluded:
                // tracing.AddSource(ActivitySources.Gamification.Name);
            }
        );

    // Add HttpContextAccessor for request enricher
    builder.Services.AddHttpContextAccessor();
    builder.Services.AddHealthChecks();

    // Add services to the container
    builder.Services.AddControllers().AddJsonOptions(o =>
    {
        o.JsonSerializerOptions.PropertyNamingPolicy = JsonNamingPolicy.CamelCase;
        o.JsonSerializerOptions.PropertyNameCaseInsensitive = true;
        o.JsonSerializerOptions.ConfigureForNodaTime(DateTimeZoneProviders.Tzdb);
        o.JsonSerializerOptions.Converters.Add(new JsonStringEnumConverter());
    });

    // Configure response compression for bandwidth optimization
    builder.Services.AddResponseCompression(options =>
    {
        options.EnableForHttps = true;
        options.Providers.Add<BrotliCompressionProvider>();
        options.Providers.Add<GzipCompressionProvider>();
    });

    builder.Services.Configure<BrotliCompressionProviderOptions>(options =>
    {
        // Balanced compression level (fast enough for 2 CPU deployment)
        options.Level = CompressionLevel.Fastest;
    });

    builder.Services.Configure<GzipCompressionProviderOptions>(options =>
    {
        // Optimal compression for speed/size trade-off
        options.Level = CompressionLevel.Optimal;
    });

    // Register Auth services
    builder.Services.AddScoped<api.Auth.IDiscordAuthService, api.Auth.DiscordAuthService>();

    // The Sidecar's downloads for Early Adopters (features/early-access-sidecar): files
    // on the stats volume, behind signed links.
    builder.Services.Configure<api.Sidecar.SidecarDownloadsOptions>(
        builder.Configuration.GetSection(api.Sidecar.SidecarDownloadsOptions.Section));
    builder.Services.AddDataProtection();

    // Shared gameplay recordings: the REPLAY feed (features/replay-feed). The view counter
    // and the file check are request-driven upkeep, not data jobs, so they run whatever
    // DISABLE_BACKGROUND_PROCESSING says.
    builder.Services.Configure<api.Recordings.RecordingsOptions>(
        builder.Configuration.GetSection(api.Recordings.RecordingsOptions.Section));
    builder.Services.AddSingleton<api.Recordings.IRecordingStorage>(sp => new api.Recordings.RecordingStorage(
        sp.GetRequiredService<Microsoft.Extensions.Options.IOptions<api.Recordings.RecordingsOptions>>(),
        sp.GetService<ILogger<api.Recordings.RecordingStorage>>()));
    // Each game's folder; Battlefield Vietnam's only when Recordings__BfvPath is set (features/bfv-through-bfstats).
    // Built by hand: the two-folder constructor would otherwise be handed BF1942's folder twice.
    builder.Services.AddSingleton<api.Recordings.IRecordingStores>(sp => new api.Recordings.RecordingStores(
        sp.GetRequiredService<api.Recordings.IRecordingStorage>(),
        sp.GetRequiredService<Microsoft.Extensions.Options.IOptions<api.Recordings.RecordingsOptions>>(),
        sp.GetService<ILogger<api.Recordings.RecordingStorage>>()));
    // A link preview waits a few seconds at most: a level picture that slow is left out.
    builder.Services.AddHttpClient(api.Recordings.RecordingLevelArt.HttpClientName, client => client.Timeout = TimeSpan.FromSeconds(4));
    builder.Services.AddSingleton<api.Recordings.IRecordingLevelArt, api.Recordings.RecordingLevelArt>();
    builder.Services.AddScoped<api.Recordings.IRecordingService, api.Recordings.RecordingService>();
    builder.Services.AddScoped<api.Recordings.IRecordingEditService, api.Recordings.RecordingEditService>();
    builder.Services.AddScoped<api.Recordings.IRecordingUploadService, api.Recordings.RecordingUploadService>();
    api.RecordingStats.RecordingStatsRegistration.AddRecordingStats(builder.Services, builder.Configuration);
    builder.Services.AddScoped<api.Recordings.IRecordingRoundService, api.Recordings.RecordingRoundService>();
    builder.Services.AddScoped<api.Recordings.IRecordingStatsRoundService, api.Recordings.RecordingStatsRoundService>();
    builder.Services.AddHostedService<api.Recordings.RecordingRoundBackfill>();
    builder.Services.AddSingleton<api.Recordings.RecordingViewCounter>();
    builder.Services.AddSingleton<api.Recordings.IRecordingViewCounter>(
        sp => sp.GetRequiredService<api.Recordings.RecordingViewCounter>());
    builder.Services.AddHostedService(sp => sp.GetRequiredService<api.Recordings.RecordingViewCounter>());
    builder.Services.AddHostedService<api.Recordings.RecordingFileReconciler>();

    // Recorded dogfights and the landing page's media per server (features/dogfights-on-stats-pages).
    builder.Services.Configure<api.Dogfights.DogfightsOptions>(
        builder.Configuration.GetSection(api.Dogfights.DogfightsOptions.Section));
    builder.Services.AddHttpClient(api.Dogfights.DogfightIndex.HttpClientName, client => client.Timeout = TimeSpan.FromSeconds(15));
    builder.Services.AddSingleton<api.Dogfights.DogfightIndex>();
    builder.Services.AddScoped<api.Dogfights.IDogfightService, api.Dogfights.DogfightService>();
    builder.Services.AddScoped<api.ServerMedia.IServerMediaService, api.ServerMedia.ServerMediaService>();
    // Replay Shorts (features/replay-shorts): clips of notable kills, on the recordings volume.
    builder.Services.Configure<api.Shorts.ShortsOptions>(
        builder.Configuration.GetSection(api.Shorts.ShortsOptions.Section));
    builder.Services.AddSingleton<api.Shorts.ShortStorage>();
    builder.Services.AddScoped<api.Shorts.IShortService, api.Shorts.ShortService>();
    builder.Services.AddScoped<api.Shorts.IShortSocialService, api.Shorts.ShortSocialService>();
    builder.Services.AddSingleton<api.Shorts.IVideoFlattener, api.Shorts.Mp4Flattener>();
    builder.Services.AddSingleton<api.Shorts.ShortTranscoder>();
    builder.Services.AddSingleton<api.Shorts.IShortTranscoder>(sp => sp.GetRequiredService<api.Shorts.ShortTranscoder>());
    builder.Services.AddHostedService(sp => sp.GetRequiredService<api.Shorts.ShortTranscoder>());
    builder.Services.AddSingleton<api.Shorts.ShortViewCounter>();
    builder.Services.AddSingleton<api.Shorts.IShortViewCounter>(
        sp => sp.GetRequiredService<api.Shorts.ShortViewCounter>());
    builder.Services.AddHostedService(sp => sp.GetRequiredService<api.Shorts.ShortViewCounter>());

    // CORS
    var allowedOrigins = CorsOriginMatcher.Parse(builder.Configuration["Cors:AllowedOrigins"]);
    builder.Services.AddCors(options =>
    {
        options.AddPolicy("default", policy =>
        {
            if (allowedOrigins.Length > 0)
            {
                policy.WithOrigins(allowedOrigins)
                      .AllowAnyHeader()
                      .AllowAnyMethod()
                      .WithExposedHeaders("WWW-Authenticate")
                      .AllowCredentials();
            }
            else
            {
                policy.AllowAnyOrigin().AllowAnyHeader().AllowAnyMethod();
            }
        });
        // The recordings feed's reads are public data: any origin may GET them (a local
        // viewer browsing the live feed), with no credentials.
        options.AddPolicy(api.Recordings.RecordingsController.PublicReadCors, policy =>
            policy.AllowAnyOrigin().AllowAnyHeader().WithMethods("GET"));
        // Sites hosted for someone else (api.Auth.SiteCors): their origins only, bearer
        // tokens only. No AllowCredentials, ever: see SiteCors.
        var siteOrigins = CorsOriginMatcher.Parse(builder.Configuration[api.Auth.SiteCors.OriginsKey]);
        options.AddPolicy(api.Auth.SiteCors.Policy, policy =>
        {
            if (siteOrigins.Length > 0)
            {
                policy.WithOrigins(siteOrigins).WithHeaders("Authorization", "Content-Type").WithMethods("GET", "POST", "PUT", "PATCH", "DELETE");
            }
        });
    });

    // JWT Auth
    var issuer = builder.Configuration["Jwt:Issuer"] ?? "";
    var audience = builder.Configuration["Jwt:Audience"] ?? "";
    var privateKeyPem = TokenServiceConfigHelpers.ReadConfigStringOrFile(builder.Configuration, "Jwt:PrivateKey", "Jwt:PrivateKeyPath");
    var signingKey = CreateRsaKey(privateKeyPem ?? throw new InvalidOperationException("JWT private key not configured. Set Jwt:PrivateKey (inline PEM) or Jwt:PrivateKeyPath (file path)."));

    builder.Services.AddAuthentication(options =>
    {
        options.DefaultAuthenticateScheme = JwtBearerDefaults.AuthenticationScheme;
        options.DefaultChallengeScheme = JwtBearerDefaults.AuthenticationScheme;
    })
    .AddJwtBearer(options =>
    {
        // A game token (features/game-sign-in) is not a JWT: the JWT handler leaves it alone
        // rather than parse it, so it is never in a token-validation failure.
        options.Events = new Microsoft.AspNetCore.Authentication.JwtBearer.JwtBearerEvents
        {
            OnMessageReceived = context =>
            {
                var header = context.Request.Headers.Authorization.ToString();
                if (header.StartsWith("Bearer " + api.GameSignIn.GameSignInRules.TokenPrefix, StringComparison.OrdinalIgnoreCase))
                    context.NoResult();
                return Task.CompletedTask;
            },
            OnTokenValidated = context =>
            {
                if (context.Principal?.HasClaim(TokenService.ClientClaim, api.AppSignIn.AppSignInRules.Bf42SiteClient) == true)
                    context.Fail("BF42 site tokens are scoped to site identity verification");
                return Task.CompletedTask;
            },
        };
        options.TokenValidationParameters = new TokenValidationParameters
        {
            ValidateIssuer = true,
            ValidIssuer = issuer,
            ValidateAudience = true,
            ValidAudience = audience,
            ValidateIssuerSigningKey = true,
            ValidateLifetime = true,
            ClockSkew = TimeSpan.FromSeconds(30),
            IssuerSigningKey = signingKey
        };
    })
    .AddJwtBearer(api.AppSignIn.Bf42SiteAuthentication.Scheme, options =>
    {
        options.MapInboundClaims = false;
        options.TokenValidationParameters = api.AppSignIn.Bf42SiteAuthentication.ValidationParameters(issuer, signingKey);
    })
    // BF1942 Remastered's own tokens (features/game-sign-in): not the default scheme, so only
    // the game's endpoints, which name it, accept one.
    .AddScheme<Microsoft.AspNetCore.Authentication.AuthenticationSchemeOptions, api.GameSignIn.GameTokenAuthenticationHandler>(
        api.GameSignIn.GameTokenAuthenticationHandler.SchemeName, null)
    // User-owned API Keys (features/user-api-keys): inherits the creating user's role and identity
    .AddScheme<Microsoft.AspNetCore.Authentication.AuthenticationSchemeOptions, api.Auth.UserApiKeyAuthHandler>(
        api.Auth.UserApiKeyAuthHandler.SchemeName, null)
    // Orchestration & backup admin key authentication (features/backup-maintenance)
    .AddScheme<Microsoft.AspNetCore.Authentication.AuthenticationSchemeOptions, api.Maintenance.MaintenanceAdminAuthHandler>(
        api.Maintenance.MaintenanceAdminAuthHandler.SchemeName, null);
    builder.Services.AddAuthorization(options =>
    {
        // Admin: role "Admin" in JWT, or escape hatch: the configured Auth:AdminEmail is always admin
        options.AddPolicy("Admin", policy =>
            policy.RequireAssertion(c =>
                c.User.IsInRole(api.Authorization.AppRoles.Admin) ||
                api.Authorization.AppRoles.HasAdminEmail(c.User)));
        // Support: role Admin/Support in JWT, or admin email escape hatch
        options.AddPolicy("Support", policy =>
            policy.RequireAssertion(c =>
                c.User.IsInRole(api.Authorization.AppRoles.Admin) ||
                c.User.IsInRole(api.Authorization.AppRoles.Support) ||
                api.Authorization.AppRoles.HasAdminEmail(c.User)));
        // Early access: an Early Adopter or an admin; Support is not let in (features/early-access-sidecar)
        options.AddPolicy(api.Authorization.AppRoles.EarlyAccessPolicy, policy =>
            policy.RequireAssertion(c => api.Authorization.AppRoles.HasEarlyAccess(c.User)));
        // A game token's scopes (features/game-sign-in): each game endpoint names the one it needs.
        api.GameSignIn.GameTokenAuthenticationHandler.AddPolicies(options);
    });

    // DI for auth services
    builder.Services.AddScoped<ITokenService, TokenService>();
    builder.Services.AddScoped<IRefreshTokenService, RefreshTokenService>();
    builder.Services.AddScoped<IApiKeyService, ApiKeyService>();
    builder.Services.AddScoped<IAccountService, AccountService>();
    builder.Services.AddScoped<api.GameProfiles.IGameProfileService, api.GameProfiles.GameProfileService>();
    builder.Services.AddScoped<api.AppSignIn.IAppSignInService, api.AppSignIn.AppSignInService>();
    builder.Services.AddScoped<api.GameSignIn.IGameSignInService, api.GameSignIn.GameSignInService>();
    builder.Services.AddSingleton<IPasswordHashService, PasswordHashService>();
    builder.Services.AddSingleton<IEmailHashService, EmailHashService>();
    // Password reset email (features/password-reset): Cloudflare Email Service when its
    // account id and token are set, otherwise log-and-drop so dev needs no credentials.
    builder.Services.Configure<CloudflareEmailOptions>(builder.Configuration.GetSection(CloudflareEmailOptions.Section));
    builder.Services.AddHttpClient(CloudflareEmailSender.HttpClientName, client =>
    {
        client.Timeout = TimeSpan.FromSeconds(15);
        client.DefaultRequestHeaders.Add("User-Agent", "bf1942-stats/1.0");
    });
    if (builder.Configuration.GetSection(CloudflareEmailOptions.Section).Get<CloudflareEmailOptions>()?.IsConfigured == true)
        builder.Services.AddSingleton<IEmailSender, CloudflareEmailSender>();
    else
        builder.Services.AddSingleton<IEmailSender, NoOpEmailSender>();
    builder.Services.AddScoped<IPasswordResetService, PasswordResetService>();
    builder.Services.AddEndpointsApiExplorer();
    builder.Services.AddSwaggerGen(c =>
    {
        c.SwaggerDoc("v1", new Microsoft.OpenApi.Models.OpenApiInfo
        {
            Title = "BF1942 Stats API",
            Version = "v1",
            Description = "API for Battlefield 1942 player and server statistics"
        });

        // Add JWT Authentication to Swagger
        c.AddSecurityDefinition("Bearer", new Microsoft.OpenApi.Models.OpenApiSecurityScheme
        {
            Description = "JWT Authorization header using the Bearer scheme. Enter 'Bearer' [space] and then your token in the text input below.",
            Name = "Authorization",
            In = Microsoft.OpenApi.Models.ParameterLocation.Header,
            Type = Microsoft.OpenApi.Models.SecuritySchemeType.ApiKey,
            Scheme = "Bearer"
        });

        c.AddSecurityRequirement(new Microsoft.OpenApi.Models.OpenApiSecurityRequirement
        {
            {
                new Microsoft.OpenApi.Models.OpenApiSecurityScheme
                {
                    Reference = new Microsoft.OpenApi.Models.OpenApiReference
                    {
                        Type = Microsoft.OpenApi.Models.ReferenceType.SecurityScheme,
                        Id = "Bearer"
                    }
                },
                Array.Empty<string>()
            }
        });

        // Custom schema ID resolver to handle conflicting class names and generic types
        c.CustomSchemaIds(type =>
        {
            // Generate unique schema IDs using full namespace and type information
            if (type.IsGenericType)
            {
                // Handle generic types like PagedResult<T>
                var genericTypeName = type.Name.Split('`')[0];
                var genericArguments = type.GetGenericArguments()
                    .Select(arg => GetUniqueTypeName(arg))
                    .ToArray();
                var namespacePart = GetNamespacePart(type.Namespace);
                return $"{namespacePart}{genericTypeName}Of{string.Join("And", genericArguments)}";
            }

            // Handle regular types with potential namespace conflicts
            return GetUniqueTypeName(type);
        });

        // Helper function to get unique type name including namespace
        static string GetUniqueTypeName(Type type)
        {
            var namespacePart = GetNamespacePart(type.Namespace);
            return $"{namespacePart}{type.Name}";
        }

        // Helper function to get a short namespace identifier
        // Uses the feature folder name (segment after "api.") to avoid collisions
        // e.g. "api.Bflist.Models" -> "Bflist", "api.DataExplorer.Models" -> "DataExplorer"
        static string GetNamespacePart(string? typeNamespace)
        {
            if (string.IsNullOrEmpty(typeNamespace))
                return "";

            var parts = typeNamespace.Split('.');
            // Feature name is the segment right after "api"
            var apiIndex = Array.IndexOf(parts, "api");
            if (apiIndex >= 0 && apiIndex + 1 < parts.Length)
                return parts[apiIndex + 1];

            return parts.Length > 0 ? parts[^1] : "";
        }
    });

    // Configure SQLite database path - check for environment variable first
    string dbPath;
    var envDbPath = Environment.GetEnvironmentVariable("DB_PATH");

    if (!string.IsNullOrEmpty(envDbPath))
    {
        // Use the environment variable path if it exists
        dbPath = envDbPath;
        Log.Information("Using database path from environment variable: {DbPath}", dbPath);
    }
    else
    {
        // Default to current directory
        dbPath = Path.Combine(Directory.GetCurrentDirectory(), "playertracker.db");
        Log.Information("Using default database path: {DbPath}", dbPath);
    }

    // Ensure the directory for the database file exists
    var dbDir = Path.GetDirectoryName(dbPath);
    if (!string.IsNullOrEmpty(dbDir))
    {
        Directory.CreateDirectory(dbDir);
    }

    // Configure SQLite connection settings.
    //
    // Do NOT add Cache=Shared here. It was added on 2026-08-16 to "coordinate in-process
    // page cache sharing" and caused a site-wide slowdown. Shared-cache mode replaces
    // WAL's snapshot isolation with table-level read/write locks between connections in
    // the same process, so an HTTP read blocks for the entire duration of any background
    // write transaction touching the same table — exactly what WAL exists to prevent.
    // Measured with a writer holding a 12s transaction: reader blocked 0ms without the
    // flag, 12,010ms with it. The failure surfaces as SQLITE_LOCKED (6 / 262
    // SQLITE_LOCKED_SHAREDCACHE), which PRAGMA busy_timeout does not govern at all —
    // only sqlite3_unlock_notify does, and Microsoft.Data.Sqlite does not use it.
    //
    // - Default Timeout: bounds Microsoft.Data.Sqlite's own BUSY/LOCKED retry loop, which
    //   is what actually decides how long a blocked command waits. It defaults to 30s and
    //   overrides the shorter PRAGMA busy_timeout, so it must be set here for the
    //   fail-fast intent documented in the busy_timeout note below to hold.
    // - journal_mode: WAL provides better concurrent read/write performance
    var connectionString = $"Data Source={dbPath};Default Timeout=5;Mode=ReadWriteCreate";

    // Register the connection interceptor as a singleton so it can be injected into DbContext
    builder.Services.AddSingleton<SqliteConnectionInterceptor>();

    builder.Services.AddDbContext<PlayerTrackerDbContext>((serviceProvider, options) =>
    {
        var interceptor = serviceProvider.GetRequiredService<SqliteConnectionInterceptor>();
        var loggerFactory = serviceProvider.GetRequiredService<ILoggerFactory>();

        options.UseSqlite(connectionString, sqliteOptions =>
        {
            sqliteOptions.CommandTimeout(60); // 60 second command timeout
        })
        .ConfigureWarnings(w => w.Ignore(Microsoft.EntityFrameworkCore.Diagnostics.RelationalEventId.PendingModelChangesWarning))
        .AddInterceptors(interceptor)
        .EnableSensitiveDataLogging(false)
        .UseLoggerFactory(loggerFactory); // Use ILoggerFactory to enable LogContext property filtering
    });

    // Register bot detection service
    builder.Services.AddSingleton<IBotDetectionService, BotDetectionService>();

    // Register the player tracking service
    builder.Services.AddScoped<PlayerTrackingService>();
    builder.Services.AddScoped<RoundBackfillService>();
    builder.Services.AddScoped<PlayerStatsService>();
    builder.Services.AddScoped<IPlayerStatsService>(sp => sp.GetRequiredService<PlayerStatsService>());

    // Register markdown sanitization service for tournament rules
    builder.Services.AddScoped<IMarkdownSanitizationService, MarkdownSanitizationService>();

    // Register tournament leaderboard services
    builder.Services.AddScoped<ITeamMappingService, TeamMappingService>();
    builder.Services.AddScoped<ITeamRankingCalculator, TeamRankingCalculator>();
    builder.Services.AddScoped<ITournamentMatchResultService, TournamentMatchResultService>();
    builder.Services.AddScoped<TournamentFeedService>();

    // Register the ServerStatsService and supporting services
    builder.Services.AddScoped<ServerStatsService>();
    builder.Services.AddScoped<IServerStatsService>(sp => sp.GetRequiredService<ServerStatsService>());
    builder.Services.AddScoped<RoundsService>();

    // Maintenance switch. Set DISABLE_BACKGROUND_PROCESSING=true to start the API
    // with every data-writing background service unregistered, so the SQLite
    // database goes quiet while the API keeps serving reads. Used to take a
    // consistent file-level copy (backup, PVC migration) without a full outage.
    //
    // Defaults to OFF — a missing, empty or misspelled value leaves background
    // processing running, so this can never silently stop data collection.
    //
    // Read once at process start: environment variables are fixed for the life of
    // the process, so flipping this requires a rollout of the deployment. It is
    // not a runtime toggle.
    var disableBackgroundProcessing =
        Environment.GetEnvironmentVariable("DISABLE_BACKGROUND_PROCESSING")?.ToLowerInvariant() == "true";

    if (disableBackgroundProcessing)
    {
        Console.WriteLine("[startup] DISABLE_BACKGROUND_PROCESSING=true — background data services will NOT be registered");
    }

    // Samples process CPU/memory for the Seq metrics dashboards. Deliberately NOT
    // gated: it touches no database, and keeping metrics flowing is exactly what
    // you want while a maintenance copy is running.
    builder.Services.AddHostedService<ProcessHealthReporter>();

    // Register the stat collector background services
    if (!disableBackgroundProcessing)
    {
        builder.Services.AddHostedService<StatsCollectionBackgroundService>();
        builder.Services.AddHostedService<RankingCalculationService>();
        builder.Services.AddHostedService<AggregateCalculationService>();
        builder.Services.AddHostedService<api.Recordings.RecordingCombatStatsBackfill>();

        // Writes sqlite_stat1, so it is gated with the other writers — a maintenance
        // copy should see a completely idle database.
        builder.Services.AddHostedService<api.Services.BackgroundJobs.SqliteStatisticsBackgroundService>();
    }

    // Register NodaTime clock for time-based services
    builder.Services.AddSingleton<IClock>(SystemClock.Instance);

    // In-memory locks for aggregate recalculation (single-process; avoids conflicts between background jobs and delete/undelete recalc)
    builder.Services.AddSingleton<api.Services.IAggregateConcurrencyService, api.Services.AggregateConcurrencyService>();

    // Centralized maintenance mode management for zero-downtime backups
    builder.Services.AddSingleton<api.Maintenance.IMaintenanceModeService, api.Maintenance.MaintenanceModeService>();

    // Register job runners (can be triggered on-demand via AdminJobsController)
    builder.Services.AddScoped<IDailyAggregateRefreshBackgroundService, DailyAggregateRefreshJob>();
    builder.Services.AddScoped<IWeeklyCleanupBackgroundService, WeeklyCleanupBackgroundService>();
    builder.Services.AddScoped<IAggregateBackfillBackgroundService, AggregateBackfillBackgroundService>();
    builder.Services.AddScoped<api.StatsCollectors.IServerPlayerRankingsRecalculationService, api.StatsCollectors.ServerPlayerRankingsRecalculationService>();

    // Register background jobs for scheduled execution.
    // The scoped job runners above stay registered either way — AdminJobsController
    // can still trigger them on demand; only the scheduled drivers are suppressed.
    if (!disableBackgroundProcessing)
    {
        builder.Services.AddHostedService<DailyAggregateRefreshBackgroundService>();
        builder.Services.AddHostedService<WeeklyCleanupJob>();
        builder.Services.AddHostedService<ServerWrappedCrunchBackgroundService>();
    }


    // Configure Redis caching with short timeouts
    var redisConnectionString = Environment.GetEnvironmentVariable("REDIS_CONNECTION_STRING") ?? "42redis.home.net:6380";
    var redisInstanceName = Environment.GetEnvironmentVariable("REDIS_INSTANCE_NAME") ?? serviceName;
    builder.Services.AddStackExchangeRedisCache(options =>
    {
        options.Configuration = $"{redisConnectionString},connectTimeout=1000,syncTimeout=1000,connectRetry=1,abortConnect=false";
        options.InstanceName = redisInstanceName;
    });

    // Configure Redis for event publishing with graceful failure handling
    builder.Services.AddSingleton<IConnectionMultiplexer>(sp =>
    {
        var logger = sp.GetRequiredService<ILogger<Program>>();
        try
        {
            var connectionString = $"{redisConnectionString},abortConnect=false";
            var connection = ConnectionMultiplexer.Connect(connectionString);
            logger.LogInformation("Redis connection established successfully");
            return connection;
        }
        catch (Exception ex)
        {
            logger.LogWarning(ex, "Redis connection failed, continuing without Redis event publishing");
            // Return a null multiplexer that will be handled gracefully
            return null!;
        }
    });

    builder.Services.AddSingleton<IDatabase>(sp =>
    {
        var multiplexer = sp.GetRequiredService<IConnectionMultiplexer>();
        return multiplexer?.GetDatabase()!;
    });

    builder.Services.AddSingleton<IPlayerEventPublisher, PlayerEventPublisher>();

    // Register caching services
    builder.Services.AddScoped<ICacheService, CacheService>();
    builder.Services.AddScoped<ICacheKeyService, CacheKeyService>();

    // In-process L1 cache. BfListApiService layers this in front of the Redis-backed
    // ICacheService for the live server snapshot, so the landing page keeps serving data
    // out of this pod's own memory even if Redis itself is unreachable.
    builder.Services.AddMemoryCache();

    // Register BFList API service with configured HTTP client and resilience
    builder.Services.AddHttpClient("BfListApi", client =>
    {
        client.Timeout = TimeSpan.FromSeconds(10);
        client.DefaultRequestHeaders.Add("User-Agent", "bf1942-stats/1.0");
    })
    .AddStandardResilienceHandler(options =>
    {
        // Configure retry policy
        options.Retry.MaxRetryAttempts = 3;
        options.Retry.BackoffType = Polly.DelayBackoffType.Exponential;
        options.Retry.Delay = TimeSpan.FromSeconds(1);
        options.Retry.MaxDelay = TimeSpan.FromSeconds(10);

        // Configure timeout policy
        options.AttemptTimeout.Timeout = TimeSpan.FromSeconds(8);
        options.TotalRequestTimeout.Timeout = TimeSpan.FromSeconds(30);

        // Configure circuit breaker
        options.CircuitBreaker.SamplingDuration = TimeSpan.FromSeconds(30);
        options.CircuitBreaker.FailureRatio = 0.5; // 50% failure rate
        options.CircuitBreaker.MinimumThroughput = 5;
        options.CircuitBreaker.BreakDuration = TimeSpan.FromSeconds(15);
    });

    builder.Services.AddHttpClient(api.Bflist.Bf1942MasterServerProvider.HttpClientName, client =>
    {
        client.Timeout = TimeSpan.FromSeconds(5);
        client.MaxResponseContentBufferSize = 64 * 1024;
    }).ConfigurePrimaryHttpMessageHandler(() => new HttpClientHandler { AllowAutoRedirect = false });
    builder.Services.AddScoped<api.Bflist.Bf1942MasterServerProvider>();
    builder.Services.AddScoped<api.Bflist.IBfListApiService, api.Bflist.BfListApiService>();

    // Register Discord webhook service for AI quality alerts
    builder.Services.Configure<api.DiscordNotifications.DiscordAIQualityOptions>(
        builder.Configuration.GetSection("DiscordAIQuality"));
    builder.Services.Configure<api.DiscordNotifications.DiscordPasswordResetOptions>(
        builder.Configuration.GetSection("DiscordPasswordReset"));
    builder.Services.AddHttpClient("DiscordWebhook", client =>
    {
        client.Timeout = TimeSpan.FromSeconds(10);
        client.DefaultRequestHeaders.Add("User-Agent", "bf1942-stats/1.0");
    });
    builder.Services.AddScoped<api.DiscordNotifications.IDiscordWebhookService, api.DiscordNotifications.DiscordWebhookService>();

    // Register Gamification Services
    builder.Services.AddScoped<api.Gamification.Services.BadgeDefinitionsService>();
    builder.Services.AddScoped<api.Gamification.Services.IBadgeDefinitionsService, api.Gamification.Services.BadgeDefinitionsService>();
    builder.Services.AddScoped<api.Gamification.Services.AchievementLabelingService>();

    builder.Services.AddScoped<api.Gamification.Services.SqliteGamificationService>();
    builder.Services.AddScoped<api.Gamification.Services.KillStreakDetector>();
    builder.Services.AddScoped<api.Gamification.Services.MilestoneCalculator>();
    builder.Services.AddScoped<api.Gamification.Services.PlacementProcessor>();
    builder.Services.AddScoped<api.Gamification.Services.TeamVictoryProcessor>();
    builder.Services.AddScoped<api.Gamification.Services.GamificationService>();

    // Register Gamification Background Service.
    // It has its own ENABLE_GAMIFICATION_PROCESSING flag checked at runtime, but
    // gate registration too so the maintenance switch is a single lever.
    if (!disableBackgroundProcessing)
    {
        builder.Services.AddHostedService<api.Gamification.Services.GamificationBackgroundService>();
    }

    // Register ImageStorage Services
    builder.Services.AddScoped<api.ImageStorage.IImageIndexingService, api.ImageStorage.ImageIndexingService>();
    builder.Services.AddScoped<api.ImageStorage.IAssetServingService, api.ImageStorage.AssetServingService>();
    // Singleton: caches the map image manifest across requests
    builder.Services.AddSingleton<api.ImageStorage.IMapImageResolver, api.ImageStorage.MapImageResolver>();
    builder.Services.AddSingleton<api.ImageStorage.IMeshGlbStoreResolver, api.ImageStorage.MeshGlbStoreResolver>();

    // Register MapDossiers services
    // Singletons: both cache filesystem indexes (the dossier manifest, the HUD icon set)
    // that would otherwise be re-read on every request
    builder.Services.AddSingleton<api.MapDossiers.IMapDossierResolver, api.MapDossiers.MapDossierResolver>();
    builder.Services.AddSingleton<api.MapDossiers.IMapDossierService, api.MapDossiers.MapDossierService>();

    // Register Armoury services
    // Singletons: the mesh index holds listings of the model trees for ten minutes, and the
    // armoury service is stateless over it and the dossier service
    builder.Services.AddSingleton<api.Armoury.IMeshArmouryIndex, api.Armoury.MeshArmouryIndex>();
    builder.Services.AddSingleton<api.Armoury.IArmouryService, api.Armoury.ArmouryService>();

    // Register ServiceRecord services (scoped: they read the player's sessions through the DbContext)
    builder.Services.AddScoped<api.ServiceRecord.IServiceRecordStore, api.ServiceRecord.ServiceRecordStore>();
    builder.Services.AddScoped<api.ServiceRecord.IServiceRecordService, api.ServiceRecord.ServiceRecordService>();
    builder.Services.AddScoped<api.ServiceRecord.ITeamMapStatsAggregator, api.ServiceRecord.TeamMapStatsAggregator>();

    // Register PlayerBanners (forum signature) services
    builder.Services.AddSingleton<api.PlayerBanners.BannerFonts>();
    builder.Services.AddSingleton<api.Signatures.SignatureArtCatalogue>();
    builder.Services.AddSingleton<api.Signatures.SignatureCanvas>();
    builder.Services.AddSingleton<api.PlayerBanners.PlayerSignatureRenderer>();
    builder.Services.AddScoped<api.PlayerBanners.IPlayerBannerService, api.PlayerBanners.PlayerBannerService>();

    // Register ServerBanners (live forum signature) services
    builder.Services.AddSingleton<api.ServerBanners.ServerSignatureRenderer>();
    builder.Services.AddScoped<api.ServerBanners.IServerBannerService, api.ServerBanners.ServerBannerService>();

    // SQLite-based analytics services
    builder.Services.AddScoped<api.GameTrends.ISqliteGameTrendsService, api.GameTrends.SqliteGameTrendsService>();
    builder.Services.AddScoped<api.PlayerStats.ISqliteLeaderboardService, api.PlayerStats.SqliteLeaderboardService>();
    builder.Services.AddScoped<api.PlayerStats.ISqlitePlayerStatsService, api.PlayerStats.SqlitePlayerStatsService>();
    builder.Services.AddScoped<api.PlayerStats.ISqlitePlayerComparisonService, api.PlayerStats.SqlitePlayerComparisonService>();

    // Register Data Explorer services
    builder.Services.AddScoped<api.DataExplorer.IDataExplorerService, api.DataExplorer.DataExplorerService>();
    builder.Services.AddScoped<api.DataExplorer.IMapPopularityService, api.DataExplorer.MapPopularityService>();

    // Register Arcade & Trivia service.
    // ArcadeService is also the IArcadeTriviaPoolBuilder, resolved from the same scoped
    // instance so a pool build reuses the caller's DbContext. The pool cache is a singleton:
    // it holds the built pools for the life of the process and single-flights builds across
    // concurrent requests.
    builder.Services.AddScoped<api.Arcade.ArcadeService>();
    builder.Services.AddScoped<api.Arcade.IArcadeService>(sp => sp.GetRequiredService<api.Arcade.ArcadeService>());
    builder.Services.AddScoped<api.Arcade.IArcadeTriviaPoolBuilder>(sp => sp.GetRequiredService<api.Arcade.ArcadeService>());
    builder.Services.AddSingleton<api.Arcade.ArcadeTriviaPoolCache>();

    // Keeps the global trivia pool built so no visitor absorbs the cost. Gated with the other
    // background work: it only reads, but a maintenance copy should see an idle database.
    if (!disableBackgroundProcessing)
    {
        builder.Services.AddHostedService<api.Arcade.ArcadeTriviaWarmupBackgroundService>();
    }

    // Register Admin Data Management service
    builder.Services.AddScoped<api.AdminData.AdminDataService>();
    builder.Services.AddScoped<api.AdminData.IAdminDataService>(sp => sp.GetRequiredService<api.AdminData.AdminDataService>());
    builder.Services.AddScoped<api.AdminData.IServerMergeService, api.AdminData.ServerMergeService>();
    builder.Services.AddScoped<api.Wrapped.IWrappedService, api.Wrapped.WrappedService>();

    // Singleton: the population-wide Wrapped leaderboards are identical for every player, so one
    // snapshot is shared by the crunch job and every on-demand request rather than being rebuilt
    // per player (which is what made a single Wrapped calculation take ~20s).
    builder.Services.AddSingleton<api.Wrapped.IWrappedPopulationStatsProvider, api.Wrapped.WrappedPopulationStatsProvider>();

    // Register Neo4j Player Relationships services (optional, only if configured)
    var neo4jConfig = builder.Configuration.GetSection("Neo4j").Get<api.PlayerRelationships.Neo4jConfiguration>();
    if (neo4jConfig != null && !string.IsNullOrEmpty(neo4jConfig.Uri))
    {
        builder.Services.AddSingleton(neo4jConfig);
        builder.Services.AddSingleton<api.PlayerRelationships.Neo4jService>();

        // Register IDriver as a singleton (provided by Neo4jService with proper configuration)
        builder.Services.AddSingleton<Neo4j.Driver.IDriver>(sp =>
        {
            var neo4jService = sp.GetRequiredService<api.PlayerRelationships.Neo4jService>();
            return neo4jService.Driver;
        });

        builder.Services.AddSingleton<api.PlayerRelationships.Neo4jMigrationService>();
        builder.Services.AddScoped<api.PlayerRelationships.PlayerRelationshipEtlService>();
        builder.Services.AddScoped<api.PlayerRelationships.PlayerRelationshipService>();

        // Add caching support
        builder.Services.AddScoped<api.PlayerRelationships.IRelationshipCacheService, api.PlayerRelationships.RelationshipCacheService>();
        builder.Services.AddScoped<api.PlayerRelationships.CachedPlayerRelationshipService>();

        // Register the cached version as the default IPlayerRelationshipService
        builder.Services.AddScoped<api.PlayerRelationships.IPlayerRelationshipService>(sp =>
            sp.GetRequiredService<api.PlayerRelationships.CachedPlayerRelationshipService>());

        // Register community detection background service
        if (!disableBackgroundProcessing)
        {
            builder.Services.AddHostedService<api.PlayerRelationships.CommunityDetectionService>();
        }

        builder.Services.AddScoped<api.PlayerRelationships.ServerProximityService>();

        builder.Logging.AddConsole().SetMinimumLevel(LogLevel.Information);
    }

    // Register AI services (Azure OpenAI + Semantic Kernel)
    builder.Services.AddAIServices(builder.Configuration);

    // Configure rate limiting for AI chat endpoint (public endpoint, needs protection)
    builder.Services.AddRateLimiter(options =>
    {
        options.RejectionStatusCode = StatusCodes.Status429TooManyRequests;
        options.AddPolicy("ai-chat", httpContext =>
            RateLimitPartition.GetFixedWindowLimiter(
                partitionKey: httpContext.Connection.RemoteIpAddress?.ToString() ?? "unknown",
                factory: _ => new FixedWindowRateLimiterOptions
                {
                    PermitLimit = 20, // 20 requests per minute per IP
                    Window = TimeSpan.FromMinutes(1),
                    QueueProcessingOrder = QueueProcessingOrder.OldestFirst,
                    QueueLimit = 2 // Allow 2 queued requests
                }));
        // The recordings feed's writes, per visitor address (the connection's own is HAProxy's).
        options.AddPolicy(api.Recordings.RecordingsController.UploadLimit, httpContext =>
            RateLimitPartition.GetFixedWindowLimiter(
                partitionKey: api.Recordings.ClientAddress.Of(httpContext),
                factory: _ => new FixedWindowRateLimiterOptions { PermitLimit = 10, Window = TimeSpan.FromHours(1) }));
        // A player's Shorts shared from the studio, per account (the limiter runs after
        // authentication), else per address.
        options.AddPolicy(api.Shorts.ShortsController.ShareLimit, httpContext =>
            RateLimitPartition.GetFixedWindowLimiter(
                partitionKey: httpContext.User.FindFirst(System.Security.Claims.ClaimTypes.NameIdentifier)?.Value
                    ?? api.Recordings.ClientAddress.Of(httpContext),
                factory: _ => new FixedWindowRateLimiterOptions { PermitLimit = 10, Window = TimeSpan.FromHours(1) }));
        options.AddPolicy(api.Recordings.RecordingsController.CommentLimit, httpContext =>
            RateLimitPartition.GetFixedWindowLimiter(
                partitionKey: api.Recordings.ClientAddress.Of(httpContext),
                factory: _ => new FixedWindowRateLimiterOptions { PermitLimit = 20, Window = TimeSpan.FromMinutes(10) }));
        // A like is a click, and a click is often taken back: more room than a comment.
        options.AddPolicy(api.Recordings.RecordingsController.ReactionLimit, httpContext =>
            RateLimitPartition.GetFixedWindowLimiter(
                partitionKey: api.Recordings.ClientAddress.Of(httpContext),
                factory: _ => new FixedWindowRateLimiterOptions { PermitLimit = 120, Window = TimeSpan.FromMinutes(10) }));
        options.AddPolicy(api.Recordings.RecordingsController.ViewLimit, httpContext =>
            RateLimitPartition.GetFixedWindowLimiter(
                partitionKey: api.Recordings.ClientAddress.Of(httpContext),
                factory: _ => new FixedWindowRateLimiterOptions { PermitLimit = 60, Window = TimeSpan.FromMinutes(1) }));
        // An app's browser sign-in (features/app-sign-in): the Allow click per account (the
        // limiter runs after authentication, so the user is known), the code exchange and the
        // refresh per address, in the spirit of the password sign-in's 20 an hour per address.
        options.AddPolicy(api.AppSignIn.AppSignInController.AuthorizeLimit, httpContext =>
            RateLimitPartition.GetFixedWindowLimiter(
                partitionKey: httpContext.User.FindFirst(System.Security.Claims.ClaimTypes.NameIdentifier)?.Value
                    ?? api.Recordings.ClientAddress.Of(httpContext),
                factory: _ => new FixedWindowRateLimiterOptions { PermitLimit = 20, Window = TimeSpan.FromMinutes(10) }));
        options.AddPolicy(api.AppSignIn.AppSignInController.TokenLimit, httpContext =>
            RateLimitPartition.GetFixedWindowLimiter(
                partitionKey: api.Recordings.ClientAddress.Of(httpContext),
                factory: _ => new FixedWindowRateLimiterOptions { PermitLimit = 20, Window = TimeSpan.FromMinutes(10) }));
        options.AddPolicy(api.AppSignIn.AppSignInController.RefreshLimit, httpContext =>
            RateLimitPartition.GetFixedWindowLimiter(
                partitionKey: api.Recordings.ClientAddress.Of(httpContext),
                factory: _ => new FixedWindowRateLimiterOptions { PermitLimit = 60, Window = TimeSpan.FromMinutes(10) }));
        // The game's device-code sign-in (features/game-sign-in): starting one per address; polling
        // per address, roomy enough for a few games behind one router at the 5 s interval (the
        // per-code pace is the service's slow_down); the site's look-ups and decisions per account,
        // which also bounds guessing a user code.
        options.AddPolicy(api.GameSignIn.GameSignInController.StartLimit, httpContext =>
            RateLimitPartition.GetFixedWindowLimiter(
                partitionKey: api.Recordings.ClientAddress.Of(httpContext),
                factory: _ => new FixedWindowRateLimiterOptions { PermitLimit = 10, Window = TimeSpan.FromMinutes(10) }));
        options.AddPolicy(api.GameSignIn.GameSignInController.PollLimit, httpContext =>
            RateLimitPartition.GetFixedWindowLimiter(
                partitionKey: api.Recordings.ClientAddress.Of(httpContext),
                factory: _ => new FixedWindowRateLimiterOptions { PermitLimit = 300, Window = TimeSpan.FromMinutes(10) }));
        options.AddPolicy(api.GameSignIn.GameSignInController.DecideLimit, httpContext =>
            RateLimitPartition.GetFixedWindowLimiter(
                partitionKey: httpContext.User.FindFirst(System.Security.Claims.ClaimTypes.NameIdentifier)?.Value
                    ?? api.Recordings.ClientAddress.Of(httpContext),
                factory: _ => new FixedWindowRateLimiterOptions { PermitLimit = 30, Window = TimeSpan.FromMinutes(10) }));
    });

    var host = builder.Build();

    // Run Neo4j migrations if enabled
    var neo4jMigrationService = host.Services.GetService<api.PlayerRelationships.Neo4jMigrationService>();
    if (neo4jMigrationService != null)
    {
        try
        {
            await neo4jMigrationService.MigrateAsync();
        }
        catch (Exception ex)
        {
            // Log but don't crash - allow app to start even if Neo4j migrations fail
            var logger = host.Services.GetRequiredService<ILogger<Program>>();
            logger.LogError(ex, "Failed to run Neo4j migrations. Neo4j features may not work correctly.");
        }
    }

    // Initialize RequestEnricher with HttpContextAccessor
    var httpContextAccessor = host.Services.GetRequiredService<IHttpContextAccessor>();
    RequestEnricher.SetHttpContextAccessor(httpContextAccessor);

    // Configure the HTTP request pipeline
    if (host.Environment.IsDevelopment())
    {
        host.UseSwagger();
        host.UseSwaggerUI(c =>
        {
            c.SwaggerEndpoint("/swagger/v1/swagger.json", "BF1942 Stats API v1");
            c.RoutePrefix = "swagger";
        });
    }

    // Enable response compression (must be early in pipeline)
    host.UseResponseCompression();

    // Strip W3C trace context headers from incoming requests
    // This ensures each API request starts its own independent trace
    // Rather than inheriting trace IDs from browser requests
    host.Use(async (httpContext, next) =>
    {
        httpContext.Request.Headers.Remove("traceparent");
        httpContext.Request.Headers.Remove("tracestate");
        await next();
    });

    // Enable routing and controllers
    host.UseRouting();

    // Add request telemetry middleware to enrich traces with request metadata
    host.UseMiddleware<RequestTelemetryMiddleware>();

    // Centralized maintenance mode middleware (blocks mutating HTTP requests when active, except maintenance controls and marked queries)
    host.UseMiddleware<api.Maintenance.MaintenanceModeMiddleware>();

    host.UseCors("default");
    host.UseAuthentication();
    // After authentication, so a policy can partition by the signed-in user (app sign-in's authorize).
    host.UseRateLimiter();
    host.UseAuthorization();

    // Serve tournament map images - configurable path via environment variable
    try
    {
        var imagePath = api.ImageStorage.TournamentImagesConfig.ResolveTournamentsPath();

        if (Directory.Exists(imagePath))
        {
            var fileProvider = new Microsoft.Extensions.FileProviders.PhysicalFileProvider(imagePath);
            var options = new StaticFileOptions
            {
                FileProvider = fileProvider,
                RequestPath = "/images/tournament-maps"
            };
            host.UseStaticFiles(options);
            host.Logger.LogInformation("Tournament images serving enabled at {ImagePath}", imagePath);
        }
        else
        {
            host.Logger.LogWarning("Tournament images directory not found at {ImagePath}. Static file serving disabled.", imagePath);
        }
    }
    catch (Exception ex)
    {
        host.Logger.LogWarning(ex, "Failed to initialize tournament image serving. This feature will be disabled.");
    }

    static SecurityKey CreateRsaKey(string pem)
    {
        using var rsa = RSA.Create();
        rsa.ImportFromPem(pem);
        return new RsaSecurityKey(rsa.ExportParameters(includePrivateParameters: false));
    }
    host.MapControllers();
    host.MapHealthChecks("/health");
    host.MapPrometheusScrapingEndpoint();

    // Ensure databases are created and migrated
    using (var scope = host.Services.CreateScope())
    {
        var dbContext = scope.ServiceProvider.GetRequiredService<PlayerTrackerDbContext>();
        var logger = scope.ServiceProvider.GetRequiredService<ILogger<Program>>();

        try
        {
            if (string.Equals(Environment.GetEnvironmentVariable("E2E_SEED"), "true", StringComparison.OrdinalIgnoreCase))
            {
                // Two shapes of throwaway database arrive here.
                //
                // An empty file wants the schema built straight from the current model:
                // worktrees often carry pending model changes that make MigrateAsync
                // refuse to run, and the file is discarded after the suite anyway.
                //
                // A fixture carved from a production backup (the bfstats-backup-both runbook)
                // already carries production's schema and its __EFMigrationsHistory, so
                // it wants the migration chain to bring it up to this branch's head.
                // EnsureCreated would silently no-op on it and leave columns missing.
                // Fully qualified: an unqualified `using Microsoft.EntityFrameworkCore.Storage`
                // collides with StackExchange.Redis on IDatabase.
                var creator = dbContext.Database
                    .GetService<Microsoft.EntityFrameworkCore.Storage.IRelationalDatabaseCreator>();
                if (await creator.HasTablesAsync())
                {
                    await dbContext.Database.MigrateAsync();
                    logger.LogInformation("E2E sqlite fixture migrated to current head");
                }
                else
                {
                    await dbContext.Database.EnsureCreatedAsync();
                    // The model has the feed's card tables but not the triggers that keep them.
                    await dbContext.Database.ExecuteSqlRawAsync(api.Recordings.RecordingCards.TriggersSql);
                    logger.LogInformation("E2E sqlite schema created from current model");
                }

                await api.E2e.E2eDatabaseSeed.ApplyAsync(dbContext);
                logger.LogInformation("E2E seed applied");
            }
            else
            {
                await dbContext.Database.MigrateAsync();
                logger.LogInformation("SQLite database migrations applied successfully");
            }

            // Configure SQLite PRAGMAs for optimal performance and to prevent locking issues
            // These need to be set after the connection is established
            var connection = dbContext.Database.GetDbConnection();
            await connection.OpenAsync();

            using var command = connection.CreateCommand();

            // Set busy_timeout - wait for locks instead of failing immediately.
            //
            // Kept deliberately short. This was raised to 30s on 2026-08-15 to stop writers
            // failing during the aggregate cycle, and it turned a write problem into a read
            // outage: a blocked writer holds its pooled connection for the whole wait, so
            // background writers drained the connection pool and HTTP reads — which SQLite
            // would have served fine, since WAL readers never block — began timing out.
            // Failing fast keeps the pool circulating and the site serving. Raise this only
            // together with a fix for whatever is holding the write lock.
            //
            // This PRAGMA alone does not bound the wait. Microsoft.Data.Sqlite wraps every
            // command in its own retry loop on BUSY/LOCKED that runs until CommandTimeout,
            // which defaults to 30s — so a 5s PRAGMA still yielded a 30s stall until
            // "Default Timeout=5" was set on the connection string. Keep the two in step.
            command.CommandText = "PRAGMA busy_timeout = 5000;";
            await command.ExecuteNonQueryAsync();
            logger.LogInformation("SQLite busy_timeout set to 5000ms");

            // Ensure WAL mode is enabled for better concurrent access
            command.CommandText = "PRAGMA journal_mode = WAL;";
            var journalMode = await command.ExecuteScalarAsync();
            logger.LogInformation("SQLite journal_mode: {JournalMode}", journalMode);

            // Passive WAL checkpoint to flush available frames safely without blocking or requiring exclusive locks
            command.CommandText = "PRAGMA wal_checkpoint(PASSIVE);";
            await command.ExecuteNonQueryAsync();
            logger.LogInformation("SQLite WAL checkpoint (PASSIVE) completed");

            await connection.CloseAsync();
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "An error occurred while applying SQLite migrations or configuring PRAGMAs");
        }

    }

    // One-shot mode for scripts/make-e2e-graph.sh: rebuild the relationship graph
    // from this database, then exit without ever listening. The HTTP equivalent
    // (POST stats/admin/jobs/neo4j-relationships-backfill) is admin-authed and
    // fire-and-forget, so a build script can neither call it nor wait on it.
    if (string.Equals(Environment.GetEnvironmentVariable("E2E_BUILD_GRAPH"), "true", StringComparison.OrdinalIgnoreCase))
    {
        using var scope = host.Services.CreateScope();
        var logger = scope.ServiceProvider.GetRequiredService<ILogger<Program>>();
        var etl = scope.ServiceProvider.GetService<api.PlayerRelationships.PlayerRelationshipEtlService>();

        if (etl is null)
        {
            logger.LogError("E2E_BUILD_GRAPH set but Neo4j is not configured — set Neo4j__Uri");
            return 1;
        }

        // The fixture inherits production's SyncedToNeo4jAt stamps, so every round
        // already looks synced. Clearing the watermark is what makes the ETL
        // reconsider them against an empty graph.
        var since = DateTime.SpecifyKind(
            DateTime.Parse(Environment.GetEnvironmentVariable("E2E_GRAPH_FROM") ?? "2000-01-01",
                System.Globalization.CultureInfo.InvariantCulture),
            DateTimeKind.Utc);

        using var bulkScope = api.Telemetry.BulkOperationContext.Begin();
        var (roundsReset, sessionsReset) = await etl.ResetNeo4jSyncWatermarkAsync(since);
        logger.LogInformation("Graph build: reset watermark for {Rounds} rounds, {Sessions} sessions",
            roundsReset, sessionsReset);

        var result = await etl.SyncPendingRelationshipsAsync(fromDate: since);
        await etl.SyncPlayerServerRelationshipsAsync(fromDate: since);

        logger.LogInformation("Graph build complete: {Rounds} rounds, {Relationships} relationships in {Seconds}s",
            result.RoundsProcessed, result.RelationshipsProcessed, result.Duration.TotalSeconds);

        await Log.CloseAndFlushAsync();
        return 0;
    }

    Log.Information("Application started successfully");
    await host.RunAsync();
}
catch (Exception ex)
{
    Log.Fatal(ex, "Application terminated unexpectedly");
    return 1;
}
finally
{
    await Log.CloseAndFlushAsync();
}

// Reached when the host shuts down normally. The E2E_BUILD_GRAPH branch above
// returns before ever listening, which is what makes the exit code meaningful
// to scripts/make-e2e-graph.sh.
return 0;
