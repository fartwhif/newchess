import { Observable } from "rxjs";
import { Board, DisplayUpdate } from "../board";
import { Piece } from "../piece";
import { Util } from "../util";
import { Blank } from "./blank";

export class Rook extends Piece {
  constructor(coords: string, type: string) {
    super(coords, type);
  }
  canMove(stageId: string, board: Board) {
    // movement validation in normalized space
    var state = board.state.asPerspective(this.color);
    var me = state.findOne((piece) => piece.selected);
    var target = state.findOne((piece) => piece.targeted);
    var hasTarget = !(target instanceof Blank);
    var cMe = me.coords;
    var cTgt = target.coords;
    var i = 0;

    var ncTgt = Util.CoordsToNormalizedNumeric(cTgt);
    var ncMe = Util.CoordsToNormalizedNumeric(cMe);

    var meX = ncMe[0];
    var meY = ncMe[1];

    var tgtX = ncTgt[0];
    var tgtY = ncTgt[1];

    var ranks = tgtY - meY;
    var files = tgtX - meX;

    if (hasTarget && target.color == me.color) {
      return false;
    }
    if (Math.abs(ranks) > 0 && Math.abs(files) > 0) {
      return false;
    }
    if (ranks > 0) {
      for (i = 1; i < ranks; i++) {
        var piece = state.normalizedGet(ncMe[0], ncMe[1] + i);
        if (!(piece instanceof Blank)) {
          return false;
        }
      }
    }
    if (ranks < 0) {
      for (i = ranks + 1; i < 0; i++) {
        var piece = state.normalizedGet(ncMe[0], ncMe[1] + i);
        if (!(piece instanceof Blank)) {
          return false;
        }
      }
    }
    if (files > 0) {
      for (i = 1; i < files; i++) {
        var piece = state.normalizedGet(ncMe[0] + i, ncMe[1]);
        if (!(piece instanceof Blank)) {
          return false;
        }
      }
    }
    if (files < 0) {
      for (i = files + 1; i < 0; i++) {
        var piece = state.normalizedGet(ncMe[0] + i, ncMe[1]);
        if (!(piece instanceof Blank)) {
          return false;
        }
      }
    }

    return true;
  }
}
