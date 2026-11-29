import axios from "axios";
import { Observable } from "rxjs";
import { Board } from "./board";
import { Display } from "./display";
import { Input } from "./input";
import { Pawn } from "./pieces/pawn";
import { Promotion } from "./promotion";
import { Util } from "./util";

export class RealResultOfMove {
  canMove: boolean;
  didMove: boolean;
  constructor({ canMove = false, didMove = false }) {
    this.canMove = canMove;
    this.didMove = didMove;
  }
}
export class MainUtil {
  input: Input;
  display: Display;
  board: Board;
  promotion: Promotion;
  rf: boolean;

  constructor(input: Input, display: Display, board: Board, promotion: Promotion) {
    this.input = input;
    this.display = display;
    this.board = board;
    this.promotion = promotion;
    this.rf = false;
  }
  canMove = (coords: string) => {
    //var newStageId = Util.makeId(6);
    this.board.target_(coords, true);
    //var canMove = board.canMove(coords, newStageId);
    var canMove = this.board.canMove(coords, "");
    this.board.target_(coords, false);
    return canMove;
  };
  move = (coords: string, verify: boolean) => {
    var obs: Observable<RealResultOfMove> = new Observable<RealResultOfMove>((_obs) => {
      this.promotion.pickCancel();
      let newStageId = Util.makeId(6);
      this.board.target_(coords, true);
      let canMove = true;
      if (verify) {
        canMove = this.board.canMove(coords, newStageId);
      }
      if (canMove) {
        this.board.move(
          coords,
          newStageId
        ).subscribe((rsltOfMove) => {
          if (rsltOfMove.success) {
            let updates = rsltOfMove.updates;
            const dsp: any = this.display;
            updates.forEach((upd) => {
              let func = upd.command;
              dsp[func](...[upd.coords, upd.arg1]);
            });
          }
          this.board.target_(coords, false);
          _obs.next({ canMove: true, didMove: rsltOfMove.success });
        });
      } else {
        this.board.target_(coords, false);
        _obs.next({ canMove: false, didMove: false });
      }
    });
    return obs;
  };
  GetBoard = () => {
    var obs: Observable<void> = new Observable<void>((_obs) => {
      this.promotion.pickCancel();
      let rfb = false;
      if (this.rf) {
        rfb = true;
      }
      let self = this;
      axios
        .get("./listener.php?op=board")
        .then((resp) => {
          let stageId = resp.data.stageId;
          let keys = Object.keys(resp.data.board);
          self.board.interrupt(self.display);
          self.board.history.push(stageId);
          for (let i = 0; i < keys.length; i++) {
            let coords = keys[i];
            let type = resp.data.board[coords];
            let piece = self.board.state.get(coords);
            if (piece.type != type) {
              self.board.set(coords, type);
              self.display.setPiece(coords, type);
              self.promotion.pickCancel();
            }
          }
          let detail = resp.data.detail;
          for (var i = 0; i < detail.length; i++) {
            let det = detail[i];
            let piece = self.board.state.get(det.coords);
            if (piece.constructor.name != "Blank") {
              let keys = Object.keys(det.detail);
              let unMoved = true;
              let ranks = null;
              for (var a = 0; a < keys.length; a++) {
                switch (keys[a]) {
                  case "moved":
                    if (det.detail[keys[a]]) {
                      unMoved = false;
                    }
                    break;
                  case "ranks":
                    ranks = det.detail[keys[a]];
                    break;
                }
              }
              piece.unMoved = unMoved;
              if (piece instanceof Pawn) {
                piece.details = { //todo: test
                  epTgtC: null,
                  id: stageId,
                  ranks: ranks,
                };
                piece.promotionTest(self.board);
              }
            }
          }
          if (rfb) {
            self.rf = false;
          }
          _obs.next();
        })
        .catch(function (error) { })
        .finally(function () { });
    });
    return obs;
  };
}
