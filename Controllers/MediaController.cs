using System.Text.RegularExpressions;
using EstimationStation.Services;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Filters;

namespace EstimationStation.Controllers;

// Runs as a resource filter — i.e. before MVC model binding. ASP.NET Core's
// FormValueProviderFactory eagerly calls Request.ReadFormAsync() for any multipart POST
// during model binding (even with no [FromForm]/IFormFile parameters), which turns an
// oversized body into a generic 400 ModelState error before the action ever runs. Checking
// Content-Length here lets us return a real 413 instead.
public class MaxBodySizeAttribute : Attribute, IAsyncResourceFilter
{
    private readonly long _maxBytes;
    public MaxBodySizeAttribute(long maxBytes) => _maxBytes = maxBytes;

    public async Task OnResourceExecutionAsync(ResourceExecutingContext context, ResourceExecutionDelegate next)
    {
        var request = context.HttpContext.Request;
        if (request.ContentLength is long len && len > _maxBytes)
        {
            context.Result = new StatusCodeResult(StatusCodes.Status413PayloadTooLarge);
            return;
        }
        var feature = context.HttpContext.Features.Get<IHttpMaxRequestBodySizeFeature>();
        if (feature != null && !feature.IsReadOnly) feature.MaxRequestBodySize = _maxBytes;
        await next();
    }
}

// Per-room shared media library for the 3D Room Scene's window view (P2/P3 of Feature 6).
[ApiController]
[Route("api/rooms/{roomName}/window-media")]
public class MediaController : ControllerBase
{
    private const long MaxUploadBytes = 15_728_640;
    private const string SessionCookie = "es_room_media";
    private const string ConnectionHeader = "X-Room-Connection";

    private static readonly Regex _idPattern = new("^[0-9a-f]{32}$", RegexOptions.Compiled);

    private readonly RoomMediaStore _store;
    private readonly RoomService _roomService;
    private readonly IRoomRepository _roomRepository;
    private readonly IDataProtector _mediaSession;

    public MediaController(RoomMediaStore store, RoomService roomService, IRoomRepository roomRepository,
        IDataProtectionProvider protection)
    {
        _store = store;
        _roomService = roomService;
        _roomRepository = roomRepository;
        _mediaSession = protection.CreateProtector("EstimationStation.RoomMediaSession.v1");
    }

    [HttpPost("session")]
    public IActionResult OpenSession(string roomName)
    {
        var normalized = RoomService.NormalizeName(roomName);
        if (!RoomService.IsValidRoomName(normalized) || _roomService.GetRoom(normalized) is not { } room)
            return NotFound();

        var connectionId = Request.Headers[ConnectionHeader].ToString();
        var browserKey = Request.Headers["X-Room-Browser"].ToString();
        if (browserKey.Length is < 1 or > 64) return StatusCode(StatusCodes.Status403Forbidden);

        lock (room)
        {
            if (!room.Participants.Any(p => p.ConnectionId == connectionId && p.Key == browserKey))
                return StatusCode(StatusCodes.Status403Forbidden);
        }

        Response.Cookies.Append(SessionCookie, _mediaSession.CreateProtector(normalized).Protect(browserKey), new CookieOptions
        {
            HttpOnly = true,
            Secure = Request.IsHttps,
            SameSite = SameSiteMode.Strict,
            Path = $"{Request.PathBase}/api/rooms/{Uri.EscapeDataString(normalized)}/window-media"
        });
        Response.Headers.CacheControl = "no-store";
        return NoContent();
    }

    [HttpPost]
    [MaxBodySize(MaxUploadBytes)]
    public async Task<IActionResult> Upload(string roomName, IFormFile? file)
    {
        if (CheckAccess(roomName, write: true, out var normalized) is { } denial) return denial;
        if (file == null || file.Length == 0) return BadRequest();

        EstimationStation.Models.MediaEntry? entry;
        try { entry = await _store.SaveAsync(normalized, file, HttpContext.RequestAborted); }
        catch (MediaBudgetExceededException) { return StatusCode(StatusCodes.Status507InsufficientStorage, "Media storage is full right now."); }
        if (entry == null) return BadRequest("Unsupported or invalid file.");
        return Ok(entry);
    }

    [HttpGet]
    public IActionResult List(string roomName)
    {
        if (CheckAccess(roomName, write: false, out var normalized) is { } denial) return denial;
        return Ok(_store.List(normalized));
    }

    [HttpGet("{id}")]
    public IActionResult Get(string roomName, string id)
    {
        if (CheckAccess(roomName, write: false, out var normalized) is { } denial) return denial;
        if (!_idPattern.IsMatch(id)) return NotFound();

        var result = _store.Open(normalized, id);
        if (result == null) return NotFound();

        var (stream, entry) = result.Value;
        Response.Headers.ETag = "\"" + entry.Id + "\"";
        return File(stream, entry.Mime, enableRangeProcessing: true);
    }

    [HttpDelete("{id}")]
    public IActionResult Delete(string roomName, string id)
    {
        if (CheckAccess(roomName, write: true, out var normalized) is { } denial) return denial;
        if (!_idPattern.IsMatch(id)) return NotFound();

        return _store.Delete(normalized, id) ? NoContent() : NotFound();
    }

    private IActionResult? CheckAccess(string roomName, bool write, out string normalized)
    {
        Response.Headers.CacheControl = "private, no-store";
        normalized = RoomService.NormalizeName(roomName);
        if (!RoomService.IsValidRoomName(normalized)) return NotFound();
        var room = _roomService.GetRoom(normalized) ?? _roomRepository.GetRoom(normalized);
        if (room == null) return NotFound();
        var cookie = Request.Cookies[SessionCookie];
        string? browserKey = null;
        if (!string.IsNullOrEmpty(cookie))
        {
            try { browserKey = _mediaSession.CreateProtector(normalized).Unprotect(cookie); }
            catch (System.Security.Cryptography.CryptographicException) { }
        }

        var connectionId = Request.Headers[ConnectionHeader].ToString();
        lock (room)
        {
            if (!write && room.Pin == null) return null;
            if (browserKey != null && room.Participants.Any(p => p.Key == browserKey
                && (!write || (p.ConnectionId == connectionId
                    && (room.SettingsLockMode == "none" || room.HostConnectionId == connectionId)))))
                return null;
        }
        return StatusCode(StatusCodes.Status403Forbidden);
    }
}
