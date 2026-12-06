using EstimationStation.Services;
using Microsoft.AspNetCore.Cors;
using Microsoft.AspNetCore.Mvc;

namespace EstimationStation.Controllers;

[ApiController]
public sealed class DailyPuzzlesController(DailyPuzzleService puzzles) : ControllerBase
{
    [HttpGet("api/daily-puzzles")]
    [EnableCors("AlwaysPuzzled")]
    public ActionResult<DailyPuzzlePack> GetDailyPuzzles()
    {
        var seconds = (int)(DateTime.UtcNow.Date.AddDays(1) - DateTime.UtcNow).TotalSeconds;
        Response.Headers.Vary = "Origin";
        Response.Headers.CacheControl = $"public, max-age={Math.Clamp(seconds, 0, 600)}";
        return puzzles.Today();
    }
}
