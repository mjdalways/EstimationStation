namespace EstimationStation.Services;

public class RoomCleanupService : BackgroundService
{
    private readonly IServiceProvider _services;
    private readonly ILogger<RoomCleanupService> _logger;
    private static readonly TimeSpan _ttl = TimeSpan.FromDays(30);
    private static readonly TimeSpan _interval = TimeSpan.FromHours(1);

    public RoomCleanupService(IServiceProvider services, ILogger<RoomCleanupService> logger)
    {
        _services = services;
        _logger = logger;
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        while (!stoppingToken.IsCancellationRequested)
        {
            // Task.Delay throws rather than returning early when the host stops, so catch it
            // here and leave the loop cleanly — same shape as ParticipantSweepService.
            try { await Task.Delay(_interval, stoppingToken); }
            catch (OperationCanceledException) { break; }

            try
            {
                Sweep(DateTime.UtcNow);
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "Room cleanup error");
            }
        }
    }

    internal void Sweep(DateTime utcNow)
    {
        using var scope = _services.CreateScope();
        var repo = scope.ServiceProvider.GetRequiredService<IRoomRepository>();
        var mediaStore = scope.ServiceProvider.GetRequiredService<RoomMediaStore>();
        var rooms = scope.ServiceProvider.GetRequiredService<RoomService>();
        var cutoff = utcNow - _ttl;
        foreach (var room in repo.GetAllRooms())
        {
            if (room.LastActivity >= cutoff || !rooms.TryEvictRoom(room.Name)) continue;
            repo.DeleteRoom(room.Name);
            mediaStore.DeleteRoom(room.Name);
            _logger.LogInformation("Deleted stale room: {Room}", room.Name);
        }
    }
}
