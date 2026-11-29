import { Observable } from "rxjs";
import { Board, DisplayUpdate } from "../board";
import { Piece } from "../piece";
import { Util } from "../util";
import { Blank } from "./blank";

export class PawnDetail {
  epTgtC: string | null = "";
  id: string = "";
  ranks: number = 0;
  constructor({ epTgtC = "", id = "", ranks = 0 }) {
    this.epTgtC = epTgtC;
    this.id = id;
    this.ranks = ranks;
  }
}
export class Pawn extends Piece {
  details: PawnDetail | null = null;
  promotion: boolean = false;
  constructor(coords: string, type: string) {
    super(coords, type);
  }

  isGuarded(board: Board) {
    var state = board.state.asPerspective(this.color);
    var me = state.findOne((piece) => piece.id == this.id);
    var cMe = me.coords;
    var ncMe = Util.CoordsToNormalizedNumeric(cMe);
    var meX = ncMe[0];
    var meY = ncMe[1];
    var tgt = null;
    var opening = false;
    if (meY < 8) {
      tgt = state.normalizedGet(meX, meY + 1);
      if (tgt instanceof Blank) {
        opening = true;
      }
    }
    if (!opening && meX < 7 && meY < 8) {
      tgt = state.normalizedGet(meX + 1, meY + 1);
      if (!(tgt instanceof Blank)) {
        opening = true;
      }
    }
    if (!opening && meX > 0 && meY < 8) {
      tgt = state.normalizedGet(meX - 1, meY + 1);
      if (!(tgt instanceof Blank)) {
        opening = true;
      }
    }

    return !opening;
  }

  promotionTest(board: Board) {
    if (this.promotion) {
      return;
    }
    var state = board.state.asPerspective(this.color);
    var me = state.findOne((piece) => piece.id == this.id);
    var cMe = me.coords;
    if (cMe.endsWith("8")) {
      this.promotion = true;
    }
  }
  canMove(stageId: string, board: Board, doNotOverwriteDetail: boolean) {
    if (this.promotion) {
      return false;
    }
    // movement validation in normalized space
    var state = board.state.asPerspective(this.color);
    var me = state.findOne((piece) => piece.selected);
    var target = state.findOne((piece) => piece.targeted);
    var hasTarget = !(target instanceof Blank);
    var cMe = me.coords;
    var cTgt = target.coords;
    var epTgt = null;

    var ncTgt = Util.CoordsToNormalizedNumeric(cTgt);
    var ncMe = Util.CoordsToNormalizedNumeric(cMe);

    var meX = ncMe[0];
    var meY = ncMe[1];

    var tgtX = ncTgt[0];
    var tgtY = ncTgt[1];

    var ranks = tgtY - meY;
    var files = tgtX - meX;

    var maxRanks = this.unMoved ? 2 : 1;

    if (hasTarget && target.color == me.color) {
      return false;
    }
    if (ranks > maxRanks) {
      return false;
    }
    if (ranks < 1) {
      return false;
    }
    if (ranks > 1 && Math.abs(files) > 0) {
      return false;
    }
    if (Math.abs(files) > 1) {
      return false;
    }

    if (Math.abs(files) == 1 && ranks != 1) {
      return false;
    }

    if (Math.abs(files) == 1 && ranks == 1) {
      var _epTgt = state.normalizedGet(ncMe[0] + files, ncMe[1]);
      if (_epTgt instanceof Pawn) {
        if (_epTgt.details != null && board.history.length > 0) {
          if (
            _epTgt.color != me.color &&
            _epTgt.details.ranks == 2 &&
            _epTgt.details.id == board.history[board.history.length - 1]
          ) {
            //piece in realspace for capture
            epTgt = board.state.findOne((piece: Piece) => piece.id == _epTgt.id);
          }
        }
      }
    }

    if (epTgt == null && Math.abs(files) == 1 && !hasTarget) {
      return false;
    }

    if ((epTgt == null && ranks == 2) || (ranks == 1 && files == 0)) {
      var TwelveOclock = state.normalizedGet(ncMe[0], ncMe[1] + 1);
      if (!(TwelveOclock instanceof Blank)) {
        return false;
      }
      if (ranks == 2) {
        var TwelveOclockSecondRank = state.normalizedGet(ncMe[0], ncMe[1] + 2);
        if (!(TwelveOclockSecondRank instanceof Blank)) {
          return false;
        }
      }
    }
    if (!doNotOverwriteDetail) {
      this.details = {
        epTgtC: epTgt == null ? null : epTgt.coords,
        id: stageId,
        ranks: ranks,
      };
    }

    return true;
  }

  pawnMove(coords: string, board: Board, displayUpdates: DisplayUpdate[], oldStageId: string, newStageId: string) {
    var obs: Observable<boolean> = new Observable<boolean>((_obs) => {
      if (this.details != null && this.details.epTgtC != null) {
        var epTgtC = this.details.epTgtC;
        var epTgtNc = Util.CoordsToNumeric(epTgtC);
        Util.wrMove(
          oldStageId,
          newStageId,
          coords,
          this.type,
          this.coords,
          epTgtC,
          0
        ).subscribe((success) => {
          if (success) {
            board.state.set(epTgtNc[0], epTgtNc[1], new Blank(epTgtC, "blank"));
            displayUpdates.push({ command: "setPiece", coords: epTgtC, arg1: "blank" });
            super._move(
              coords,//board.coords,
              false,
              oldStageId,
              newStageId
            ).subscribe((success2) => {
              if (success2) {
                this.unMoved = false;
              }
              _obs.next(success2);
            });
          } else {
            _obs.next(false);
          }
        });
      } else {
        Util.wrMove(
          oldStageId,
          newStageId,
          coords,
          this.type,
          this.coords,
          "",
          this.details?.ranks ?? 0
        ).subscribe((success) => {
          if (success) {
            super._move(
              coords,
              false,
              oldStageId,
              newStageId
            ).subscribe((success2) => {
              if (success2) {
                this.unMoved = false;
                this.promotionTest(board);
              }
              _obs.next(success2);
            });
          } else {
            _obs.next(false);
          }
        });
      }
    });
    return obs;
  }
}
